#!/usr/bin/env python3
"""Real-container fault injection for single-writer recovery, against an Evumi image.

Uses the production commands and mounts, its own network, volumes and Redis, and removes them all.
Run it on a disposable Docker host:

  python3 tests/integration/single-writer-containers.py --image evumi:local --runtime runc
  python3 tests/integration/single-writer-containers.py --image evumi:local --runtime runsc

It first measures whether this runtime keeps a container's writable layer across a restart, and
holds the recovery behaviour to that measurement instead of assuming either answer.
"""
import argparse, json, secrets, subprocess, time, uuid
parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument('--image', required=True)
parser.add_argument('--redis-image', default='redis:7.4.6-alpine')
parser.add_argument('--runtime', default='runc')
args = parser.parse_args()
run = 'evumi-writer-' + uuid.uuid4().hex[:10]
volumes, containers, results = [], [], {'runtime': args.runtime}
SERVICES = {
 'analytics': {'command': ['--smol', 'run', 'apps/analytics/src/index.ts'], 'port': 8788, 'mount': '/data/analytics', 'record': '/data/analytics/.analytics-ownership'},
 'app': {'command': ['run', 'scripts/berth-gateway.ts'], 'port': 8797, 'mount': '/data/control', 'record': '/data/control/.app-ownership'},
}
token = secrets.token_hex(32)
env = {'APP_URL': 'http://localhost:8797', 'EVUMI_DIRECT_PREVIEW_ORIGIN': 'http://localhost:8797', 'EVUMI_ORIGIN_SECRET': secrets.token_hex(32),
 'BIND_HOST': '0.0.0.0', 'PORT': '8797', 'ANALYTICS_PORT': '8788', 'BETTER_AUTH_SECRET': secrets.token_hex(32), 'INTERNAL_API_SECRET': token,
 'SQLITE_PATH': '/data/control/control.sqlite', 'ANALYTICS_DATA_DIR': '/data/analytics', 'IMPORTS_DATA_DIR': '/data/imports', 'REDIS_URL': 'redis://redis:6379/0',
 'ANALYTICS_URL': 'http://analytics:8788', 'EVUMI_HANDOFF': '1', 'EVUMI_HANDOFF_BOOTSTRAP': '1', 'EVUMI_HANDOFF_COMPATIBILITY': 'container-fault-v1',
 'DUCKDB_MEMORY_LIMIT': '128MB', 'DUCKDB_THREADS': '1'}

def docker(*command, check=True, timeout=120):
 p = subprocess.run(['docker', *command], text=True, capture_output=True, timeout=timeout)
 if check and p.returncode: raise RuntimeError(f"docker {command[0]}: {p.stderr[-800:]}")
 return (p.stdout + p.stderr if command[0] == 'logs' else p.stdout).strip()
def volume(name):
 name = f'{run}-{name}'
 if name not in volumes: docker('volume', 'create', name); volumes.append(name)
 return name
def flags(values): return [part for key, value in values.items() for part in ('-e', f'{key}={value}')]
def one_off(script, *mounts, extra=None):
 """Runs under the default runtime: these only read or prepare volumes."""
 return docker('run', '--rm', '--network', run, *[part for m in mounts for part in ('-v', m)], *flags(extra or {}), '--entrypoint', 'bun', args.image, *script)
def state(name): return json.loads(docker('inspect', name))[0]['State']
def record(service, running=None):
 spec = SERVICES[service]
 if running: return json.loads(docker('exec', running, 'cat', spec['record'] + '/ownership.json')) # Quick enough to observe `draining`.
 return json.loads(one_off(['-e', f"console.log(await Bun.file('{spec['record']}/ownership.json').text())"], f"{volume(service)}:{spec['mount']}"))
def create(service, label, platform):
 spec, name = SERVICES[service], f'{run}-{service}-{label}'
 private = ['-v', f'{volume(service + "-" + label + "-instance")}:/var/lib/evumi-instance'] if platform else []
 own = {**env, **({'EVUMI_INSTANCE_STATE_DIR': '/var/lib/evumi-instance', 'EVUMI_INSTANCE_ID': name} if platform else {})}
 docker('create', '--name', name, '--runtime', args.runtime, '--network', run, '--network-alias', service, '--memory', '768m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '-v', f"{volume(service)}:{spec['mount']}", '-v', f'{volume("imports")}:/data/imports', *private, *flags(own), '--entrypoint', 'bun', args.image, *spec['command'])
 containers.append(name); return name
def wait(label, probe, timeout=60):
 deadline, last = time.monotonic() + timeout, None
 while time.monotonic() < deadline:
  try:
   if probe(): return
  except Exception as error: last = error
  time.sleep(.3)
 raise AssertionError(f'timed out: {label} ({last})')
def http(name, port, path, code='r.ok'):
 # Inside the container: works for every runtime and needs no published port.
 script = f"const r=await fetch('http://127.0.0.1:{port}{path}');process.exit({code}?0:1)"
 return subprocess.run(['docker', 'exec', name, 'bun', '-e', script], capture_output=True, timeout=30).returncode == 0
def ready(name, service):
 def probe():
  if not state(name)['Running']: raise RuntimeError('exited: ' + docker('logs', '--tail', '20', name))
  return http(name, SERVICES[service]['port'], '/_evumi/ready')
 wait(f'{name} ready', probe)
def start_redis():
 docker('run', '-d', '--name', f'{run}-redis', '--network', run, '--network-alias', 'redis', '-v', f'{volume("redis")}:/data', args.redis_image, 'redis-server', '--appendonly', 'yes', '--appendfsync', 'always')
 if f'{run}-redis' not in containers: containers.append(f'{run}-redis')
 wait('redis', lambda: docker('exec', f'{run}-redis', 'redis-cli', 'ping') == 'PONG')
def send(app):
 script = ("const r=await fetch('http://127.0.0.1:8787/api/event',{method:'POST',headers:{'content-type':'text/plain','user-agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'},"
  "body:JSON.stringify({n:'pageview',u:'https://fault.evumi.test/',d:'fault.evumi.test'})});console.log(r.status)")
 return docker('exec', app, 'bun', '-e', script)
def events(analytics, scope):
 body = json.dumps({'teamId': scope['teamId'], 'siteId': scope['site']['id'], 'start': int(time.time() * 1000) - 7200000, 'end': int(time.time() * 1000) + 3600000, 'timezone': 'UTC'})
 script = f"const r=await fetch('http://127.0.0.1:8788/overview-totals',{{method:'POST',headers:{{authorization:'Bearer '+process.env.INTERNAL_API_SECRET,'content-type':'application/json'}},body:{json.dumps(body)}}});const b=await r.json();console.log(b.events??b.current?.events??b.totals?.events)"
 return int(docker('exec', analytics, 'bun', '-e', script))
def readable(analytics, scope, count): wait(f'{count} accepted events readable', lambda: events(analytics, scope) == count, 120)

try:
 docker('network', 'create', run)
 # 1. Does this runtime keep the writable layer? A container without any mount answers that.
 probe = f'{run}-layer'; containers.append(probe)
 docker('run', '-d', '--name', probe, '--runtime', args.runtime, '--entrypoint', 'bun', args.image, '-e',
  "const f='/home/bun/marker';console.log(await Bun.file(f).exists()?'kept':'absent');await Bun.write(f,'x')")
 wait('layer probe', lambda: not state(probe)['Running']); docker('start', probe); wait('layer probe restart', lambda: docker('logs', probe).count('\n') >= 1 and not state(probe)['Running'])
 keeps = docker('logs', probe).splitlines()[-1] == 'kept'
 results['writableLayerSurvivesRestart'] = keeps; print('writable layer survives a restart:', keeps, flush=True)

 start_redis()
 scope = json.loads(one_off(['run', 'scripts/bootstrap.ts'], f'{volume("app")}:/data/control', f'{volume("imports")}:/data/imports',
  extra={**env, 'BOOTSTRAP_EMAIL': 'owner@fault.evumi.test', 'BOOTSTRAP_PASSWORD': secrets.token_urlsafe(24), 'BOOTSTRAP_DOMAIN': 'fault.evumi.test', 'BOOTSTRAP_TIMEZONE': 'UTC'}).splitlines()[-1])

 # 2. Platform identity: hard kills, including one inside `draining`, then the same containers restart.
 pair = {service: create(service, 'platform', True) for service in SERVICES}; accepted = 0
 for name in pair.values(): docker('start', name)
 for service, name in pair.items(): ready(name, service)
 for turn in ['active', 'draining', 'active']:
  assert send(pair['app']) == '202'; accepted += 1; readable(pair['analytics'], scope, accepted)
  if turn == 'draining':
   docker('pause', f'{run}-redis') # Unanswered commands hold the shutdown open.
   for name in pair.values(): docker('kill', '--signal', 'TERM', name)
   wait('both draining', lambda: all(record(service, name)['phase'] == 'draining' for service, name in pair.items()), 4)
  for name in pair.values(): docker('kill', name)
  if turn == 'draining': docker('unpause', f'{run}-redis')
  for service in SERVICES: assert record(service)['phase'] == turn, (service, record(service)['phase'])
  for name in pair.values(): docker('start', name)
  for service, name in pair.items(): ready(name, service)
  readable(pair['analytics'], scope, accepted)
 for name in pair.values(): assert 'recovered ownership' in docker('logs', name)
 results['platformIdentityRecovers'] = True; print('platform identity recovers after SIGKILL and draining', flush=True)

 # 3. Redis and its DNS name disappear first, then docker stop with the default 10 seconds.
 assert send(pair['app']) == '202'; accepted += 1; readable(pair['analytics'], scope, accepted)
 docker('rm', '-f', f'{run}-redis'); time.sleep(2)
 for service, name in pair.items():
  began = time.monotonic(); docker('stop', '--time', '10', name)
  assert state(name)['ExitCode'] == 0, (service, state(name)['ExitCode'], docker('logs', '--tail', '20', name))
  assert record(service)['phase'] == 'vacant'
  results[f'{service}StopSecondsWithoutRedis'] = round(time.monotonic() - began, 1)
 start_redis(); print('clean stop without Redis', flush=True)

 # 4. No platform identity: the outcome must follow the measured writable layer.
 plain = {service: create(service, 'plain', False) for service in SERVICES}
 for name in plain.values(): docker('start', name)
 for service, name in plain.items(): ready(name, service)
 readable(plain['analytics'], scope, accepted)
 for name in plain.values(): docker('kill', name)
 before = {service: record(service) for service in SERVICES}
 for name in plain.values(): docker('start', name)
 if keeps:
  for service, name in plain.items(): ready(name, service)
 else:
  for service, name in plain.items():
   wait('refusal is explained', lambda: 'reason=identity-missing' in docker('logs', name), 90)
   assert record(service) == before[service], 'a container without proof changed the record'
 results['withoutPlatform'] = 'recovered' if keeps else 'refused'; print('without platform identity:', results['withoutPlatform'], flush=True)

 # 5. A different container on the same volume never takes a record whose owner was killed.
 for name in plain.values(): docker('rm', '-f', name)
 before = {service: record(service) for service in SERVICES}
 for service in SERVICES:
  other = create(service, 'other', True); docker('start', other)
  wait('contender is refused', lambda: 'reason=identity-missing' in docker('logs', other), 90)
  assert record(service) == before[service]; docker('rm', '-f', other)
 # 6. Offline recovery with the shipped tool, then a normal start with every event intact.
 for service, spec in SERVICES.items():
  mounts, seen = [f'{volume(service)}:{spec["mount"]}', f'{volume("backup")}:/data/imports'], before[service]
  base = ['run', 'scripts/ownership.ts']; where = ['--directory', spec['record'], '--backup', f'/data/imports/{service}']
  one_off([*base, 'backup', *where], *mounts)
  done = json.loads(one_off([*base, 'recover', *where, '--expect-generation', str(seen['generation']), '--expect-phase', seen['phase'], '--expect-owner', seen['owner']['id'], '--writers-stopped', '--apply'], *mounts))
  assert done['applied'] and record(service) == {'protocol': 1, 'generation': seen['generation'] + 1, 'phase': 'vacant', 'owner': None}
 final = {service: create(service, 'final', True) for service in SERVICES}
 for name in final.values(): docker('start', name)
 for service, name in final.items(): ready(name, service)
 readable(final['analytics'], scope, accepted)
 assert send(final['app']) == '202'; readable(final['analytics'], scope, accepted + 1)
 results.update(contenderRefused=True, offlineRecovery=True, acceptedEvents=accepted + 1, result='PASS')
 print(json.dumps(results))
except Exception:
 for name in containers: print(name, docker('logs', '--tail', '40', name, check=False).replace(token, '[test-value]'), flush=True)
 raise
finally:
 for name in reversed(containers): docker('rm', '-f', name, check=False)
 for name in volumes: docker('volume', 'rm', name, check=False)
 docker('network', 'rm', run, check=False)
