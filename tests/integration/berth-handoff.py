#!/usr/bin/env python3
"""Synthetic gVisor handoff test; creates and cleans its own volumes and Redis.
Requires a disposable test node with cached Evumi and Redis images. No production
service IDs, data directories, secrets or routes are used.
"""
from pathlib import Path
import argparse, subprocess, base64
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--ssh-target', required=True)
parser.add_argument('--image', required=True, help='Cached official Evumi image ID/digest')
parser.add_argument('--candidate-image', help='Published candidate image ID/digest; skips source overlays when provided')
parser.add_argument('--redis-image', required=True, help='Cached Redis image ID/digest')
args = parser.parse_args()
r = Path(__file__).resolve().parents[2]
paths=['packages/shared/src/handoff.ts','packages/shared/src/http-server.ts','packages/shared/src/ownership.ts','packages/shared/src/runtime-cleanup.ts','packages/shared/package.json','packages/db/src/index.ts','packages/db/src/owned-sqlite.ts','packages/analytics/src/index.ts','apps/server/src/index.ts','apps/server/src/runtime.ts','apps/analytics/src/index.ts','apps/analytics/src/runtime.ts','apps/server/src/module/auth.ts','apps/server/src/module/web.ts','apps/server/src/services/retained-assets.ts','apps/server/src/services/origin-gateway.ts','scripts/berth-gateway.ts']
files={p:base64.b64encode((r/p).read_bytes()).decode() for p in paths}
code=r'''
import json,base64,pathlib,tempfile,subprocess,time,uuid,threading,urllib.request,urllib.error,shutil,secrets
files=FILES
root=pathlib.Path(tempfile.mkdtemp(prefix='evumi-full-handoff-'));run=uuid.uuid4().hex[:10]
network='evumi-full-net-'+run;volumes={k:'evumi-full-'+run+'-'+k for k in ['control','analytics','imports']};containers=[];stop=threading.Event();thread=None
image=TEST_IMAGE
candidate_image=TEST_CANDIDATE_IMAGE
def cmd(args,timeout=35):
 p=subprocess.run(args,text=True,capture_output=True,timeout=timeout)
 if p.returncode:raise RuntimeError(p.stderr[-1200:]+p.stdout[-1000:])
 return (p.stdout+p.stderr if args[1:2]==['logs'] else p.stdout).strip()
for path,b64 in files.items():
 p=root/'overlay'/path;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(base64.b64decode(b64))
proxy="""const routes={app:"",analytics:""};
for(const [role,port] of [["app",8125],["analytics",8126]])Bun.serve({hostname:"0.0.0.0",port,idleTimeout:120,async fetch(req){const u=new URL(req.url);if(u.pathname==="/__fixture/route"&&req.method==="POST"){routes[role]=await req.text();return new Response("ok");}if(!routes[role])return new Response("not ready",{status:503});return fetch(new URL(u.pathname+u.search,routes[role]),{method:req.method,headers:req.headers,body:req.body,redirect:"manual"});}});"""
(root/'proxy.ts').write_text(proxy)
def inspect(name):return json.loads(cmd(['docker','inspect',name]))[0]
def ip(name):return inspect(name)['NetworkSettings']['Networks'][network]['IPAddress']
def call(url,path='/',data=None,cookie='',headers=None):
 h={'Cookie':cookie,'Host':'localhost:8125',**(headers or {})};req=urllib.request.Request(url+path,data=data,headers=h)
 try:
  with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=20) as res:return res.status,res.read(),res.headers
 except urllib.error.HTTPError as e:return e.code,e.read(),e.headers
common=[]
def create(role,argv,bootstrap=False,overrides=None,start=True,patched=True):
 name='evumi-full-'+run+'-'+role;containers.append(name)
 if role.startswith('app'):argv=['run','scripts/berth-gateway.ts']
 env=root/(role+'.env');env.write_text('\n'.join(common+['EVUMI_HANDOFF_BOOTSTRAP='+str(int(bootstrap))]+[k+'='+v for k,v in (overrides or {}).items()])+'\n');env.chmod(0o600)
 args=['docker','create','--name',name,'--runtime=runsc','--network',network,'--memory='+('768m' if role=='bootstrap' else '512m'),'--cpus=1','--pids-limit=256','--cap-drop=ALL','--security-opt=no-new-privileges','--env-file',str(env),'--entrypoint','bun']
 for k,target in [('control','/data/control'),('analytics','/data/analytics'),('imports','/data/imports')]:
  if (role.startswith('app') or role=='bootstrap') and k=='analytics':continue
  if role.startswith('analytics') and k=='control':continue
  args+=['--mount','type=volume,source='+volumes[k]+',target='+target]
 cmd(args+[(candidate_image or image) if patched else image,*argv]);
 for path in (files if patched and not candidate_image else []):cmd(['docker','cp',str(root/'overlay'/path),name+':/app/'+path])
 if role=='app1':
  legacy=root/'handoff-old-v1.js';legacy.write_text('console.log("retained old page");')
  cmd(['docker','cp',str(legacy),name+':/app/apps/web/dist/client/assets/handoff-old-v1.js'])
 if start:cmd(['docker','start',name])
 return name

def wait(name,fail=False):
 deadline=time.monotonic()+25
 while time.monotonic()<deadline:
  logs=cmd(['docker','logs',name])
  expected = ('handoff failed' in logs) if fail else ('handoff ready' in logs or 'owner ready' in logs)
  if expected:return
  if 'handoff failed' in logs:raise RuntimeError('unexpected handoff failure: '+logs[-2200:])
  if not inspect(name)['State']['Running']:raise RuntimeError('process exited: '+logs[-600:])
  time.sleep(.05)
 raise RuntimeError('not ready: '+cmd(['docker','logs',name])[-600:])
errors=[];metrics=[];accepted=[0];reads=[0];cancel_verified=False
try:
 cmd(['docker','network','create','--internal',network])
 for volume in volumes.values():cmd(['docker','volume','create',volume])
 redis_image=TEST_REDIS_IMAGE
 redis='evumi-full-'+run+'-redis';containers.append(redis)
 cmd(['docker','run','-d','--name',redis,'--runtime=runsc','--network',network,'--network-alias','redis','--user','redis','--memory=128m','--cpus=0.3','--cap-drop=ALL','--security-opt=no-new-privileges',redis_image,'redis-server','--save','','--appendonly','no'])
 for attempt in range(100):
  try:
   if cmd(['docker','exec',redis,'redis-cli','ping'])=='PONG':break
  except RuntimeError:pass
  time.sleep(.05)
 else:raise RuntimeError('test Redis not ready')
 proxyname='evumi-full-'+run+'-proxy';containers.append(proxyname)
 cmd(['docker','create','--name',proxyname,'--runtime=runsc','--network',network,'--network-alias','fixture-proxy','--memory=128m','--cpus=0.5','--cap-drop=ALL','--security-opt=no-new-privileges','--entrypoint','bun',image,'/tmp/proxy.ts']);cmd(['docker','cp',str(root/'proxy.ts'),proxyname+':/tmp/proxy.ts']);cmd(['docker','start',proxyname]);base='http://'+ip(proxyname)+':8125';analytics_proxy='http://'+ip(proxyname)+':8126'
 common=['EVUMI_DIRECT_PREVIEW_ORIGIN=http://localhost:8125','EVUMI_ORIGIN_SECRET='+secrets.token_hex(32),'BIND_HOST=0.0.0.0','PORT=8797','ANALYTICS_PORT=8788','APP_URL=http://localhost:8125','BETTER_AUTH_SECRET='+secrets.token_hex(32),'INTERNAL_API_SECRET='+secrets.token_hex(32),'SQLITE_PATH=/data/control/control.sqlite','ANALYTICS_DATA_DIR=/data/analytics','IMPORTS_DATA_DIR=/data/imports','REDIS_URL=redis://redis:6379/0','ANALYTICS_URL=http://fixture-proxy:8126','EVUMI_HANDOFF=1','EVUMI_HANDOFF_COMPATIBILITY=evumi-fixture-v1','DUCKDB_MEMORY_LIMIT=96MB','DUCKDB_THREADS=1','BOOTSTRAP_EMAIL=owner@handoff.evumi.test','BOOTSTRAP_PASSWORD='+secrets.token_urlsafe(24),'BOOTSTRAP_DOMAIN=handoff.evumi.test','BOOTSTRAP_TIMEZONE=UTC']
 bootstrap=create('bootstrap',['run','scripts/bootstrap.ts'])
 deadline=time.monotonic()+15
 while inspect(bootstrap)['State']['Running'] and time.monotonic()<deadline:time.sleep(.1)
 if inspect(bootstrap)['State']['ExitCode']!=0:
  logs=cmd(['docker','logs',bootstrap])
  for item in common:
   value=item.split('=',1)[1]
   if len(value)>=20:logs=logs.replace(value,'[test-value]')
  raise RuntimeError('bootstrap failed: '+json.dumps({k:inspect(bootstrap)['State'][k] for k in ['Running','ExitCode','OOMKilled','Error']})+' '+logs[-1600:])
 # Fixture setup created the data offline; only protocol-aware versions run after this point.
 analytics1=create('analytics1',['run','apps/analytics/src/index.ts'],True,patched=False);wait(analytics1)
 assert call(analytics_proxy,'/__fixture/route',('http://'+ip(analytics1)+':8788/').encode())[0]==200
 app1=create('app1',['run','apps/server/src/index.ts'],True,patched=False)
 wait(app1)
 assert call(base,'/__fixture/route',('http://'+ip(app1)+':8797/').encode())[0]==200
 env=dict(x.split('=',1) for x in common)
 assert call(base,'/_evumi/handoff')[0]==404,'private ownership controls exposed'
 print('fixture app health',call(base,'/health/ready')[:2],flush=True)
 login=call(base,'/api/auth/sign-in/email',json.dumps({'email':env['BOOTSTRAP_EMAIL'],'password':env['BOOTSTRAP_PASSWORD']}).encode(),headers={'Content-Type':'application/json','Origin':'http://localhost:8125'})
 assert login[0]==200,('login',login[0],login[1][:150])
 cookie='; '.join(v.split(';')[0] for v in login[2].get_all('Set-Cookie',[]))
 me=json.loads(call(base,'/api/me',cookie=cookie)[1]);site=next(s for s in me['sites'] if s['domain']=='handoff.evumi.test')
 start=int(time.time()*1000)-60000;end=start+3600000;report='/api/sites/'+site['id']+'/overview?start='+str(start)+'&end='+str(end)
 baseline=json.loads(call(base,report,cookie=cookie)[1])['events']
 def traffic():
  while not stop.is_set():
   try:
    t=time.monotonic();s,body,_=call(base,'/api/me',cookie=cookie);metrics.append((time.monotonic()-t)*1000)
    if s!=200 or not any(x['id']==site['id'] for x in json.loads(body).get('sites',[])):errors.append('session:'+str(s))
    else:reads[0]+=1
    payload={'n':'HandoffValidation','u':'https://handoff.evumi.test/check','d':'handoff.evumi.test','p':{'sequence':str(accepted[0])}}
    t=time.monotonic();s,body,_=call(base,'/api/event',json.dumps(payload).encode(),headers={'Content-Type':'text/plain','User-Agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'});metrics.append((time.monotonic()-t)*1000)
    if s==202:accepted[0]+=1
    else:errors.append('intake:'+str(s))
    t=time.monotonic();s,body,_=call(base,report,cookie=cookie);metrics.append((time.monotonic()-t)*1000)
    if s!=200 or 'events' not in json.loads(body):errors.append('report:'+str(s))
   except Exception as e:errors.append(type(e).__name__+':'+str(e))
   time.sleep(.02)
 thread=threading.Thread(target=traffic);thread.start();time.sleep(.3)
 app2=create('app2',['run','apps/server/src/index.ts'],start=False)
 app3=create('app3',['run','apps/server/src/index.ts'],start=False)
 cmd(['docker','start',app2,app3]);wait(app2);wait(app3)
 for app in [app2,app3]:
  for port in [8787,8797]:
   for path in ['/_evumi/ready','/health/ready']:
    assert call('http://'+ip(app)+':'+str(port),path)[0]==200,('unready concurrent instance',app,port,path)
 cmd(['docker','stop','--time','15',app3])
 assert inspect(app3)['State']['ExitCode']==0,'concurrent app retirement failed'
 assert call(base,'/__fixture/route',('http://'+ip(app2)+':8797/').encode())[0]==200
 cmd(['docker','stop','--time','5',app1])
 assert call(base,'/assets/handoff-old-v1.js')[:2]==(200,b'console.log("retained old page");'),'old browser chunk lost after replacement'
 # Exercise Bun's real HEAD transport before the next owner handoff. The old
 # implementation leaked its active counter because Bun never consumed the body.
 for attempt in range(3):
  request=urllib.request.Request('http://'+ip(app2)+':8787/__fixture/head-drain',method='HEAD')
  try: response=urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request,timeout=10)
  except urllib.error.HTTPError as error: response=error
  with response:
   assert response.status==404 and response.read()==b''
 for turn in range(3):
  rollback=create('app-rollback-'+str(turn),['run','apps/server/src/index.ts']);wait(rollback)
  cmd(['docker','stop','--time','15',rollback])
  assert inspect(rollback)['State']['ExitCode']==0,'app graceful rollback failed'
  assert call(base,'/api/me',cookie=cookie)[0]==200,'session lost on repeated rollback'
 cancel_verified=True
 analytics2=create('analytics2',['run','apps/analytics/src/index.ts']);wait(analytics2)
 assert call(analytics_proxy,'/__fixture/route',('http://'+ip(analytics2)+':8788/').encode())[0]==200
 cmd(['docker','stop','--time','5',analytics1])
 bad=create('analytics-bad',['run','apps/analytics/src/index.ts'],overrides={'DUCKDB_MEMORY_LIMIT':'invalid-test-value'});wait(bad,True)
 for path in ['/_evumi/ready','/health/ready']:
  assert call('http://'+ip(bad)+':8788',path)[0]==503,'failed candidate passed readiness'
 rollback_analytics=create('analytics-rollback',['run','apps/analytics/src/index.ts']);wait(rollback_analytics)
 cmd(['docker','stop','--time','15',rollback_analytics])
 assert inspect(rollback_analytics)['State']['ExitCode']==0,'analytics graceful rollback failed'
 time.sleep(5);stop.set();thread.join(25)
 deadline=time.monotonic()+20;final=None
 while time.monotonic()<deadline:
  s,body,_=call(base,report,cookie=cookie)
  if s==200:
   final=json.loads(body)
   if final['events']==baseline+accepted[0]:break
  time.sleep(.1)
 assert not errors,errors[:8]
 assert final and final['events']==baseline+accepted[0],('persistence mismatch',accepted[0],final and final.get('events'))
 print(json.dumps({'authenticatedReads':reads[0],'acceptedEvents':accepted[0],'persistedEventDelta':final['events']-baseline,'failedRequests':len(errors),'maxRequestMs':round(max(metrics),2),'appReplacement':True,'concurrentAppAdmission':True,'failedCandidateReadinessRejected':True,'analyticsReplacement':True,'analyticsFailedCandidateRecovery':True,'appCancellationAfterActivation':cancel_verified,'analyticsCancellationAfterActivation':True,'loginThroughProxy':True,'previousReleaseAssetRetained':True,'directPreviewGateway':True,'privateControlRouteBlocked':True,'productionDataUsed':False}),flush=True)
except Exception:
 for name in containers:
  if name.endswith(('app1','app2','app3','analytics1','analytics2','analytics-bad','proxy','redis')):
   logs=cmd(['docker','logs',name])
   for item in common:
    value=item.split('=',1)[1]
    if len(value)>=20:logs=logs.replace(value,'[test-value]')
   print(name,logs[-3000:],flush=True)
 raise
finally:
 stop.set()
 if thread:thread.join(25)
 for c in reversed(containers):
  subprocess.run(['docker','stop','--time','3',c],capture_output=True,timeout=12)
  subprocess.run(['docker','rm','-f',c],capture_output=True,timeout=12)
 for volume in volumes.values():subprocess.run(['docker','volume','rm',volume],capture_output=True,check=True,timeout=12)
 subprocess.run(['docker','network','rm',network],capture_output=True,check=True,timeout=12)
 shutil.rmtree(root)
'''.replace('FILES',repr(files)).replace('TEST_IMAGE',repr(args.image)).replace('TEST_REDIS_IMAGE',repr(args.redis_image)).replace('TEST_CANDIDATE_IMAGE',repr(args.candidate_image))
p=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=15','--',args.ssh_target,'python3 -'],input=code,text=True)
raise SystemExit(p.returncode)
