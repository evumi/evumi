#!/usr/bin/env python3
"""Local Docker fault injection, isolated volume/network, no host bind mounts."""
import json, pathlib, re, shutil, subprocess, tempfile, time, urllib.request, uuid, os, socket
root = pathlib.Path(__file__).resolve().parents[2]
name = 'evumi-restart-' + uuid.uuid4().hex[:10]
base = os.environ.get('EVUMI_RESTART_TEST_IMAGE', 'oven/bun:1.4.4-slim')
# runc keeps a container's writable layer across restarts. For runsc use single-writer-containers.py.
runtime = os.environ.get('EVUMI_RESTART_TEST_RUNTIME', 'runc')
containers = []
def docker(*args):
 return subprocess.check_output(['docker', *args], text=True).strip()
def request(port, path):
 with urllib.request.urlopen(f'http://127.0.0.1:{port}{path}', timeout=3) as r:
  return r.status, r.read().decode()
def ready(port):
 deadline = time.monotonic()+40
 while time.monotonic()<deadline:
  try:
   if request(port, '/health/ready')[0] == 200: return
  except Exception: pass
  time.sleep(.2)
 raise AssertionError('fixture did not recover readiness')
try:
 with tempfile.TemporaryDirectory() as tmp:
  # The handoff module and everything it imports; a hand-kept list went stale once already.
  copied, queue = set(), ['handoff.ts']
  while queue:
   file = queue.pop()
   if file in copied: continue
   copied.add(file); shutil.copy(root/'packages/shared/src'/file, tmp)
   queue += [name+'.ts' for name in re.findall(r"from '\./([a-z-]+)'", (root/'packages/shared/src'/file).read_text())]
  source = (root/'tests/fixtures/restart-owner/server.ts').read_text().replace('../../../packages/shared/src/handoff', './handoff')
  pathlib.Path(tmp, 'server.ts').write_text(source)
  pathlib.Path(tmp, 'Dockerfile').write_text(f'FROM {base}\nUSER root\nCOPY . /restart-test/\nCMD ["bun", "/restart-test/server.ts"]\n')
  docker('build', '-q', '-t', name, tmp)
 docker('network', 'create', name)
 docker('volume', 'create', name)
 for suffix in ['a', 'b']:
  c = name+'-'+suffix
  with socket.socket() as listener:
   listener.bind(('127.0.0.1', 0)); assigned_port = listener.getsockname()[1]
  docker('run', '-d', '--runtime', runtime, '--name', c, '--network', name, '--memory', '192m', '--restart', 'on-failure:5', '-v', name+':/data', '-p', f'127.0.0.1:{assigned_port}:8787', name)
  containers.append(c)
  port = docker('port', c, '8787/tcp').rsplit(':',1)[1]
  ready(port)
  if suffix == 'a': first_port = port
 # B owns the writer; A forwards. Kill B from inside PID 1, preserving Docker restart policy.
 owner_before = json.loads(request(port, '/write')[1])
 request(port, '/crash')
 time.sleep(1)
 ready(port); ready(first_port)
 owner_after = json.loads(request(port, '/write')[1])
 assert owner_before['owner'] == owner_after['owner'], (owner_before, owner_after)
 assert owner_after['count']['n'] == 2, owner_after
 assert json.loads(request(first_port, '/')[1]) == owner_after
 state = json.loads(docker('inspect', containers[-1]))[0]
 assert state['RestartCount'] >= 1 and state['State']['Running'], state['State']
 assert state['HostConfig']['RestartPolicy'] == {'Name':'on-failure','MaximumRetryCount':5}
 print(json.dumps({'result':'PASS','restart_count':state['RestartCount'],'same_owner':True,'persisted_writes':2,'standby_ready':True}))
except Exception:
 for c in containers:
  subprocess.run(['docker', 'logs', '--tail', '50', c])
 raise
finally:
 for c in containers: subprocess.run(['docker','rm','-f',c], stdout=subprocess.DEVNULL)
 for kind in ['volume','network','image']: subprocess.run(['docker',kind,'rm',name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
