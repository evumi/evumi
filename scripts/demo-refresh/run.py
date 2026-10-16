#!/usr/bin/env python3
"""Bounded synthetic-demo task for the host-network rolling Compose deployment."""
import argparse, fcntl, json, os, re, shutil, subprocess, tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=Path('/opt/evumi'))
    parser.add_argument('--nginx', type=Path, default=Path('/etc/nginx/conf.d/evumi.conf'))
    parser.add_argument('--site-id', required=True)
    args = parser.parse_args()
    root = args.directory.resolve()
    os.umask(0o077)
    # Never overlap another tick or an application cutover.
    with open(root/'demo-refresh.lock', 'a') as tick, open(root/'rollout.lock', 'a') as rollout:
        try:
            fcntl.flock(tick, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(rollout, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            print('Demo refresh deferred: another refresh or deployment is active')
            return
        available = re.search(r'^MemAvailable:\s+(\d+)', Path('/proc/meminfo').read_text(), re.M)
        if not available or int(available[1]) < 120*1024 or shutil.disk_usage(root).free < 80*1024**2:
            print('Demo refresh deferred: insufficient spare memory or disk')
            return
        ports = re.findall(r'proxy_pass http://127\.0\.0\.1:(\d+);', args.nginx.read_text())
        if len(ports) != 1 or ports[0] not in ['8787', '8797']:
            raise RuntimeError('Cannot identify the active application port')
        service = 'app' if ports[0] == '8787' else 'app_next'
        compose = ['docker', 'compose', '--env-file', str(root/'deploy.env'), '-f', str(root/'compose.yml'), '-f', str(root/'compose.rollout.json')]
        cid = subprocess.check_output(compose + ['ps', '-q', service], cwd=root, text=True).strip()
        if not cid or '\n' in cid:
            raise RuntimeError('Expected one active application container')
        config = json.loads(subprocess.check_output(['docker', 'inspect', cid]))[0]
        if not config['State']['Running'] or config['HostConfig']['NetworkMode'] != 'host':
            raise RuntimeError('Expected the running host-network application')
        env = dict(value.split('=', 1) for value in config['Config']['Env'])
        mount = next(m for m in config['Mounts'] if m['Destination'] == '/data/control' and m['Type'] == 'bind')
        # Separate cgroup: a demo task cannot OOM the serving application container.
        with tempfile.NamedTemporaryFile(mode='w', dir=root, prefix='.demo-env-') as secrets:
            for name in ['SQLITE_PATH', 'REDIS_URL', 'INGEST_TEAM_PARTITIONS']:
                value = env.get(name, '')
                if '\n' in value or '\r' in value:
                    raise RuntimeError('Invalid environment value')
                if value: secrets.write(name + '=' + value + '\n')
            secrets.flush()
            command = ['docker', 'run', '--rm', '-i', '--pull=never', '--name', 'evumi-demo-refresh',
                '--network', 'host', '--memory', '96m', '--memory-swap', '96m', '--cpus', '0.10', '--pids-limit', '64',
                '--mount', 'type=bind,src='+mount['Source']+',dst=/data/control', '--workdir', '/app',
                '--env-file', secrets.name, '--env', 'DEMO_SITE_ID='+args.site_id,
                '--entrypoint', 'timeout', config['Image'], '--signal=TERM', '--kill-after=5', '50s', 'bun', '--smol', 'run', '-']
            with open(root/'ops/demo-refresh/refresh.js', 'rb') as bundle:
                result = subprocess.run(command, stdin=bundle, capture_output=True, timeout=65)
            if result.returncode:
                # Keep arbitrary Docker/Redis diagnostics out of scheduled logs.
                raise RuntimeError('Demo task failed; its durable checkpoint will be retried')
            print(result.stdout.decode().strip())


if __name__ == '__main__':
    try: main()
    except Exception as error:
        print(str(error) if isinstance(error, RuntimeError) else 'Demo runner failed; checkpoint retained')
        raise SystemExit(1)
