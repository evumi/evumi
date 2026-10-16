#!/usr/bin/env python3
"""Two app slots behind host Nginx. Never run two DuckDB owners. See docs/rolling-deploy.md."""
import argparse, copy, fcntl, json, os, re, shutil, sqlite3, subprocess, sys, time
from pathlib import Path
from urllib.request import urlopen


def run(args, cwd=None):
    result = subprocess.run(args, cwd=cwd, text=True, capture_output=True)
    if result.returncode:
        # Compose output can contain interpolated secrets. Keep details on the host only.
        raise RuntimeError('Command failed: ' + ' '.join(args[:2]))
    return result.stdout


def write_private(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(value)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temporary, path)


def switch_proxy(content, old_port, new_port):
    old = f'proxy_pass http://127.0.0.1:{old_port};'
    if content.count(old) != 1:
        raise ValueError('Expected exactly one matching Evumi proxy_pass; no routing changed')
    return content.replace(old, f'proxy_pass http://127.0.0.1:{new_port};')


def candidate_service(template, image, port):
    if template.get('network_mode') != 'host':
        raise ValueError('This runner requires the documented host-network deployment')
    result = copy.deepcopy(template)
    result.pop('container_name', None)
    result['image'] = image
    result['environment']['PORT'] = str(port)
    result['environment']['BIND_HOST'] = '127.0.0.1'
    result['healthcheck']['test'] = ['CMD', 'bun', '--smol', '-e',
        "process.exit((await fetch('http://127.0.0.1:'+process.env.PORT+'/health/ready')).ok?0:1)"]
    return result


def ready(port, timeout=60, version=None):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            for route in ['/health/live', '/health/ready', '/health/reports']:
                with urlopen(f'http://127.0.0.1:{port}{route}', timeout=5) as response:
                    value = json.load(response)
                    if route.endswith('/live') and version and value.get('version') != version:
                        raise ValueError('Unexpected release version')
            return
        except Exception:
            time.sleep(1)
    raise RuntimeError('Candidate did not pass live, intake and report health checks')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=Path('/opt/evumi'))
    parser.add_argument('--image', help='Already pulled/built, reviewed image reference')
    parser.add_argument('--nginx', type=Path, default=Path('/etc/nginx/conf.d/evumi.conf'))
    parser.add_argument('--ports', type=int, nargs=2, default=[8787, 8797])
    parser.add_argument('--drain-seconds', type=int, default=70)
    parser.add_argument('--upgrade-analytics', action='store_true')
    parser.add_argument('--rollback', type=Path, help='Restore a backup made by this runner; does not restore databases')
    args = parser.parse_args()
    root = args.directory.resolve()
    os.umask(0o077)
    with open(root / 'rollout.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deploy(args, root)


def deploy(args, root):
    override = root / 'compose.rollout.json'
    base = ['docker', 'compose', '--env-file', str(root/'deploy.env'), '-f', str(root/'compose.yml')]
    def compose(*command, path=override):
        return run(base + (['-f', str(path)] if path.exists() else []) + list(command), root)
    def container(service, path=override):
        value = compose('ps', '-a', '-q', service, path=path).strip()
        if not value or '\n' in value:
            raise RuntimeError('Expected one container for ' + service)
        return value
    def reload_proxy(content):
        write_private(args.nginx, content)
        run(['nginx', '-t'])
        run(['nginx', '-s', 'reload'])
    def rollback(backup):
        state = json.loads((backup/'state.json').read_text())
        previous = backup/'compose.rollout.json'
        compose('up', '-d', '--no-build', '--no-deps', state['active'], path=previous)
        if state['upgradeAnalytics']:
            # Compose stops the replacement writer before starting the previous image.
            compose('up', '-d', '--no-build', '--no-deps', 'analytics', path=previous)
        ready(state['oldPort'])
        reload_proxy((backup/'nginx.conf').read_text())
        write_private(override, previous.read_text())
        compose('stop', '-t', '60', state['candidate'], path=backup/'candidate.json')
        print('ROLLBACK_OK', state['active'], flush=True)
    if args.rollback:
        rollback(args.rollback.resolve())
        return
    if not args.image or len(set(args.ports)) != 2 or args.drain_seconds < 65:
        raise ValueError('Set --image, two distinct ports and at least 65 drain seconds')
    config = json.loads(compose('config', '--format', 'json'))
    nginx = args.nginx.read_text()
    ports = [p for p in args.ports if f'proxy_pass http://127.0.0.1:{p};' in nginx]
    if len(ports) != 1:
        raise ValueError('Cannot uniquely identify active app port')
    old_port = ports[0]
    new_port = next(p for p in args.ports if p != old_port)
    active = 'app' if old_port == args.ports[0] else 'app_next'
    candidate = 'app_next' if active == 'app' else 'app'
    old_id = container(active)
    old_image = json.loads(run(['docker','inspect',old_id]))[0]['Image']
    image = json.loads(run(['docker','image','inspect',args.image]))[0]
    image_id = image['Id']
    version = (image.get('Config',{}).get('Labels') or {}).get('org.opencontainers.image.version')
    if not version:
        raise ValueError('Image needs a release version label')
    mem = re.search(r'^MemAvailable:\s+(\d+)', Path('/proc/meminfo').read_text(), re.M)
    if not mem or int(mem[1]) < 160*1024:
        raise RuntimeError('Less than 160 MiB available for overlapping app instances')
    if shutil.disk_usage(root).free < 80*1024**2:
        raise RuntimeError('Less than 80 MiB free; preserve data/backups before freeing build artifacts')
    replacement = switch_proxy(nginx, old_port, new_port)
    old_override = json.loads(override.read_text()) if override.exists() else {'services':{}}
    # Pin rollback images even when a mutable tag is supplied.
    old_override.setdefault('services',{}).setdefault(active,{})['image'] = old_image
    if args.upgrade_analytics:
        owner = container('analytics')
        old_override['services'].setdefault('analytics',{})['image'] = json.loads(run(['docker','inspect',owner]))[0]['Image']
    new_override = copy.deepcopy(old_override)
    new_override['services'][candidate] = candidate_service(config['services'][active], image_id, new_port)
    # Absolute mounts from Compose config keep storage identical in both app slots.
    new_override['services'][active] = candidate_service(config['services'][active], old_image, old_port)
    if args.upgrade_analytics:
        new_override['services'].setdefault('analytics',{})['image'] = image_id
    stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    backup = root / ('rollout-' + stamp)
    backup.mkdir(mode=0o700)
    write_private(backup/'compose.rollout.json', json.dumps(old_override))
    write_private(backup/'candidate.json', json.dumps(new_override))
    write_private(backup/'nginx.conf', nginx)
    write_private(backup/'state.json', json.dumps({'active':active,'candidate':candidate,'oldPort':old_port,'newPort':new_port,'upgradeAnalytics':args.upgrade_analytics,'version':version}))
    source_dir = next(v['source'] for v in config['services'][active]['volumes'] if v['target']=='/data/control')
    source = sqlite3.connect('file:'+str(Path(source_dir)/'control.sqlite')+'?mode=ro',uri=True)
    target = sqlite3.connect(backup/'control.sqlite')
    source.backup(target);target.close();source.close()
    print('PREPARED', version, 'backup='+str(backup), flush=True)
    switched = False
    writer_stopped = False
    try:
        # Create first; retain previous hashed bundles so already-open tabs can lazy-load.
        compose('up', '--no-start', '--no-build', '--no-deps', candidate, path=backup/'candidate.json')
        new_id = container(candidate, path=backup/'candidate.json')
        run(['docker','cp',old_id+':/app/apps/web/dist/client/assets',str(backup/'assets')])
        run(['docker','cp',str(backup/'assets')+'/.',new_id+':/app/apps/web/dist/client/assets/'])
        shutil.rmtree(backup/'assets')
        compose('start', candidate, path=backup/'candidate.json')
        ready(new_port, version=version)
        reload_proxy(replacement)
        switched = True
        write_private(override, json.dumps(new_override))
        print('TRAFFIC_SWITCHED', candidate, new_port, flush=True)
        if args.upgrade_analytics:
            compose('stop','-t','60','analytics')
            writer_stopped = True
            data_dir = next(v['source'] for v in config['services']['analytics']['volumes'] if v['target']=='/data/analytics')
            run(['tar','czf',str(backup/'analytics.tar.gz'),'-C',data_dir,'.'])
            compose('up','-d','--no-build','--no-deps','analytics')
            writer_stopped = False
        ready(new_port, version=version)
        # Nginx reload keeps previous workers/connections until drained.
        deadline = time.monotonic() + args.drain_seconds
        while time.monotonic() < deadline:
            time.sleep(min(5, deadline-time.monotonic()))
        ready(new_port, version=version)
        compose('stop','-t','60',active)
        print('DEPLOYED', version, 'active='+candidate, 'analytics='+('upgraded' if args.upgrade_analytics else 'unchanged'), flush=True)
    except BaseException:
        if switched or writer_stopped:
            rollback(backup)
        else:
            # Restore even if nginx -t/reload failed between writing config and switching.
            reload_proxy(nginx)
            compose('stop','-t','60',candidate,path=backup/'candidate.json')
        raise


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('DEPLOY_FAILED:', str(error), file=sys.stderr)
        sys.exit(1)
