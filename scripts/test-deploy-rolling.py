import importlib.util, json, tempfile, unittest, sqlite3
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('rolling',Path(__file__).with_name('deploy-rolling.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class RolloutTests(unittest.TestCase):
 def scenario(self,fail_check=0):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);control=root/'control';control.mkdir();sqlite3.connect(control/'control.sqlite').close()
   nginx=root/'nginx.conf';original='location / { proxy_pass http://127.0.0.1:8787; }';nginx.write_text(original)
   (root/'compose.yml').write_text('{}');(root/'deploy.env').write_text('')
   template={'image':'old','network_mode':'host','environment':{'PORT':'8787','INTERNAL_API_SECRET':'private-value'},'volumes':[{'type':'bind','source':str(control),'target':'/data/control'}],'healthcheck':{'test':['CMD','true']},'mem_limit':'224m'}
   calls=[];checks=0;clock=0
   def run(args,cwd=None):
    calls.append(args)
    if args[:3]==['docker','image','inspect']:return json.dumps([{'Id':'sha256:new','Config':{'Labels':{'org.opencontainers.image.version':'1.2.3'}}}])
    if args[:2]==['docker','inspect']:return json.dumps([{'Image':'sha256:old'}])
    if args[:2]==['docker','cp']:
     if args[-1].endswith('/assets'):Path(args[-1]).mkdir()
    if 'config' in args:return json.dumps({'services':{'app':template}})
    if 'ps' in args:return 'id-'+args[-1]
    return ''
   def ready(*args,**kwargs):
    nonlocal checks
    checks+=1
    if checks==fail_check:raise RuntimeError('simulated health failure')
   def sleep(seconds):
    nonlocal clock
    clock+=seconds
   read=Path.read_text
   def read_text(p,*a,**kw):
    return 'MemAvailable: 300000 kB' if str(p)=='/proc/meminfo' else read(p,*a,**kw)
   args=SimpleNamespace(image='new',nginx=nginx,ports=[8787,8797],drain_seconds=70,upgrade_analytics=False,rollback=None)
   with patch.object(m,'run',run),patch.object(m,'ready',ready),patch.object(m.time,'monotonic',lambda:clock),patch.object(m.time,'sleep',sleep),patch.object(Path,'read_text',read_text),patch.object(m.shutil,'disk_usage',return_value=SimpleNamespace(free=1024**3)):
    if fail_check:
     with self.assertRaises(RuntimeError):m.deploy(args,root)
     self.assertEqual(nginx.read_text(),original)
    else:
     m.deploy(args,root)
     self.assertIn(':8797;',nginx.read_text())
     saved=json.loads((root/'compose.rollout.json').read_text())
     self.assertEqual(saved['services']['app_next']['environment']['PORT'],'8797')
     self.assertEqual(saved['services']['app_next']['environment']['INTERNAL_API_SECRET'],'private-value')
     self.assertEqual((root/'compose.rollout.json').stat().st_mode&0o777,0o600)
     self.assertGreaterEqual(clock,70)
    self.assertFalse(any(c[-1:] in [['analytics'],['redis']] for c in calls))
    return calls
 def test_success_preserves_writer_and_drains_previous_app(self):
  calls=self.scenario();self.assertTrue(any('stop' in c and c[-1]=='app' for c in calls))
 def test_failed_candidate_never_stops_old_app(self):
  calls=self.scenario(1);self.assertFalse(any('stop' in c and c[-1]=='app' for c in calls))
 def test_failed_post_switch_check_restores_route_and_image(self):
  calls=self.scenario(2);self.assertTrue(any('up' in c and c[-1]=='app' for c in calls))
 def test_ambiguous_nginx_and_unsupported_topology_rejected(self):
  with self.assertRaises(ValueError):m.switch_proxy('proxy_pass http://127.0.0.1:8787;'*2,8787,8797)
  with self.assertRaises(ValueError):m.candidate_service({'network_mode':'bridge'},'new',8797)

if __name__=='__main__':unittest.main()
