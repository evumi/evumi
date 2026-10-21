#!/usr/bin/env python3
"""Isolated 1/2/4-owner analytics comparison. No production endpoints or volumes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import threading
import time

ROOT = Path(__file__).resolve().parent.parent

def command(args, **kwargs):
    return subprocess.run(args, check=True, text=True, capture_output=True, **kwargs).stdout.strip()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', required=True, help='Already built Evumi image, used by every process')
    parser.add_argument('--smoke', action='store_true', help='Local wiring check, not a capacity result')
    parser.add_argument('--seconds', type=int, default=60)
    parser.add_argument('--seed', type=int, default=400000)
    parser.add_argument('--rates', default='100,300,600')
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--scenarios', default='balanced,hot', help='balanced, hot, or both (comma-separated)')
    args = parser.parse_args()
    if args.smoke:
        args.seconds, args.seed, args.rates, args.repeats = 5, 1600, '20', 1
    rates = [int(rate) for rate in args.rates.split(',')]
    scenarios = args.scenarios.split(',')
    if not scenarios or any(s not in ('balanced', 'hot') for s in scenarios):
        parser.error('Scenarios must be balanced and/or hot')
    if not 1 <= args.seconds <= 600 or not 16 <= args.seed <= 1600000 or args.seed % 16 or not 1 <= args.repeats <= 10 or any(not 1 <= r <= 5000 for r in rates):
        parser.error('Invalid workload bounds; seed must be a multiple of 16')
    host = json.loads(command(['docker', 'info', '--format', '{{json .}}']))
    if host['NCPU'] < 4 or host['MemTotal'] < 7 * 1024**3:
        raise RuntimeError('This fixture needs at least 4 Docker CPUs and 7 GiB RAM')
    image = json.loads(command(['docker', 'image', 'inspect', args.image]))[0]
    host_arch = {'aarch64': 'arm64', 'x86_64': 'amd64'}.get(host['Architecture'], host['Architecture'])
    emulated = image['Architecture'] != host_arch
    if emulated and not args.smoke:
        raise RuntimeError('Capacity comparisons require a native-architecture image; rebuild on the target host')
    source_hash = hashlib.sha256((ROOT / 'apps/analytics/src/index.ts').read_bytes()).hexdigest()
    image_hash = command(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'sha256sum', image['Id'], '/app/apps/analytics/src/index.ts']).split()[0]
    if source_hash != image_hash:
        raise RuntimeError('Image analytics entry point differs from checkout; build the intended revision first')
    sources = command(['git', 'ls-files', '--', 'apps/analytics', 'packages/analytics', 'packages/queue',
                       'packages/shared', 'packages/imports', 'bun.lock'], cwd=ROOT).splitlines()
    source_manifest = {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in sources}
    image_lines = command(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'sha256sum',
                           image['Id'], *[f'/app/{p}' for p in sources]]).splitlines()
    image_manifest = {line.split()[1].removeprefix('/app/'): line.split()[0] for line in image_lines}
    if source_manifest != image_manifest:
        raise RuntimeError('Image analytics/queue/shared/import source differs from checkout; rebuild before testing')
    run_id = time.strftime('%Y%m%d-%H%M%S') + '-' + secrets.token_hex(2)
    output = ROOT / '.benchmark' / 'processes' / run_id
    output.mkdir(parents=True, mode=0o700)
    metadata = {'imageId': image['Id'], 'revision': command(['git', 'rev-parse', 'HEAD'], cwd=ROOT),
                'dirty': bool(command(['git', 'status', '--porcelain'], cwd=ROOT)),
                'analyticsEntrySha256': source_hash, 'sourceSha256': source_manifest,
                'smokeOnly': args.smoke, 'imageArchitecture': image['Architecture'], 'emulated': emulated,
                'host': {key: host.get(key) for key in ('NCPU', 'MemTotal', 'Architecture', 'KernelVersion', 'OperatingSystem', 'Driver')},
                'settings': vars(args), 'trials': []}
    (output / 'manifest.json').write_text(json.dumps(metadata, indent=2))
    print(f'Results: {output}', flush=True)
    for repeat in range(args.repeats):
        order = [[1, 2, 4], [4, 2, 1], [2, 4, 1]][repeat % 3]
        for scenario in scenarios:
            for processes in order:
                label = f'r{repeat + 1}-{scenario}-p{processes}'
                trial = output / label
                trial.mkdir()
                # The runtime image uses uid 1000; output contains synthetic data only.
                trial.chmod(0o777)
                project = f'evumi-process-bench-{run_id}-{label}'
                secret = secrets.token_hex(32)
                common = {'image': image['Id'], 'init': True, 'restart': 'no', 'stop_grace_period': '60s',
                          'labels': {'evumi.fixture': 'process-benchmark'}}
                env = {'NODE_ENV': 'production', 'BIND_HOST': '0.0.0.0', 'ANALYTICS_PORT': '8788',
                       'INTERNAL_API_SECRET': secret, 'BETTER_AUTH_SECRET': secrets.token_hex(32),
                       'ANALYTICS_DATA_DIR': '/data/analytics', 'IMPORTS_DATA_DIR': '/data/imports',
                       'DUCKDB_MEMORY_LIMIT': f'{2048 // processes}MiB', 'DUCKDB_THREADS': str(4 // processes),
                       'DUCKDB_MAX_ATTACHED': str(8 // processes), 'INGEST_ACTIVE_WORKERS': str(4 // processes)}
                services = {'redis': {'image': 'redis:7.4.6-alpine', 'restart': 'no', 'cpuset': '0', 'cpus': .25,
                                     'mem_limit': '512m', 'memswap_limit': '512m',
                                     'command': ['redis-server', '--appendonly', 'yes', '--appendfsync', 'always', '--maxmemory', '384mb', '--maxmemory-policy', 'noeviction'],
                                     'volumes': ['queue:/data'], 'labels': common['labels']}}
                volumes = {'queue': {}}
                for i in range(processes):
                    volumes[f'data-{i}'] = {}
                    services[f'analytics-{i}'] = {**common, 'cpuset': '1-3', 'cpus': 3 / processes,
                        'mem_limit': f'{4096 // processes}m', 'memswap_limit': f'{4096 // processes}m',
                        'command': ['bun', '--smol', 'run', 'apps/analytics/src/index.ts'],
                        'environment': {**env, 'REDIS_URL': f'redis://redis:6379/{i}'},
                        'volumes': [f'data-{i}:/data/analytics'], 'depends_on': ['redis']}
                services['driver'] = {**common, 'cpuset': '0', 'cpus': .75, 'mem_limit': '1536m', 'memswap_limit': '1536m',
                    'command': ['bun', 'run', 'benchmarks/processes/workload.ts'],
                    'environment': {'BENCH_ISOLATED': 'yes', 'BENCH_PROCESSES': str(processes),
                        'BENCH_SECONDS': str(args.seconds), 'BENCH_SEED': str(args.seed), 'BENCH_RATES': args.rates,
                        'BENCH_READERS': '2' if args.smoke else '8', 'BENCH_SCENARIO': scenario, 'INTERNAL_API_SECRET': secret},
                    'volumes': [f'{ROOT / "benchmarks/processes"}:/app/benchmarks/processes:ro', f'{trial}:/results']}
                config = trial / 'compose.json'
                config.write_text(json.dumps({'name': project, 'services': services, 'volumes': volumes,
                                              'networks': {'default': {'internal': True}}}, indent=2))
                config.chmod(0o600)
                compose = ['docker', 'compose', '--project-name', project, '-f', str(config)]
                stop = threading.Event()
                def sample():
                    with (trial / 'resources.jsonl').open('w') as logfile:
                        while not stop.is_set():
                            try:
                                ids = command(['docker', 'ps', '-q', '--filter', f'label=com.docker.compose.project={project}']).split()
                                if ids:
                                    lines = command(['docker', 'stats', '--no-stream', '--format', '{{json .}}', *ids])
                                    logfile.write(json.dumps({'time': time.time(), 'containers': [json.loads(line) for line in lines.splitlines()]}) + '\n')
                                    logfile.flush()
                            except subprocess.CalledProcessError:
                                pass
                            stop.wait(1)
                monitor = threading.Thread(target=sample, daemon=True)
                failed = None
                try:
                    command([*compose, 'up', '-d', *[f'analytics-{i}' for i in range(processes)]])
                    monitor.start()
                    print(f'Starting {label}', flush=True)
                    with (trial / 'workload.log').open('w') as log:
                        subprocess.run([*compose, 'run', '--name', project + '-driver', '--no-deps', 'driver'], check=True,
                                       stdout=log, stderr=subprocess.STDOUT, timeout=1800 + len(rates) * (args.seconds + 180))
                    ids = command([*compose, 'ps', '-aq']).split()
                    before_restart = json.loads(command(['docker', 'inspect', *ids]))
                    precheck = [{'name': item['Name'], 'state': item['State'], 'restartCount': item['RestartCount']} for item in before_restart]
                    (trial / 'before-restart.json').write_text(json.dumps(precheck, indent=2))
                    if any(row['state']['OOMKilled'] or row['restartCount'] for row in precheck):
                        raise RuntimeError('OOM or unexpected restart during the workload')
                    if any(not row['state']['Running'] for row in precheck if '-driver' not in row['name']):
                        raise RuntimeError('A benchmark service stopped during the workload')
                    # Recover the same volumes with fresh owner processes, then audit again.
                    command([*compose, 'restart', *[f'analytics-{i}' for i in range(processes)]])
                    with (trial / 'restart.log').open('w') as log:
                        subprocess.run([*compose, 'run', '--rm', '--no-deps', '-e', 'BENCH_VERIFY=yes', 'driver'], check=True,
                                       stdout=log, stderr=subprocess.STDOUT, timeout=300)
                    ids = command([*compose, 'ps', '-aq']).split()
                    inspected = json.loads(command(['docker', 'inspect', *ids]))
                    evidence = [{'name': item['Name'], 'image': item['Image'], 'state': item['State'], 'restartCount': item['RestartCount'],
                                 'limits': {k: item['HostConfig'][k] for k in ('NanoCpus', 'CpusetCpus', 'Memory', 'MemorySwap')}} for item in inspected]
                    (trial / 'containers.json').write_text(json.dumps(evidence, indent=2))
                    if any(item['state']['OOMKilled'] for item in evidence):
                        raise RuntimeError('Container OOM detected')
                    result = json.loads((trial / 'result.json').read_text())
                    metadata['trials'].append({'label': label, 'path': str(trial), 'passed': all(s['passed'] for s in result['stages']), 'restartVerified': True})
                except Exception as exc:
                    failed = exc
                    metadata['trials'].append({'label': label, 'path': str(trial), 'error': str(exc)})
                finally:
                    stop.set()
                    if monitor.is_alive(): monitor.join(timeout=10)
                    (trial / 'services.log').write_text(command([*compose, 'logs', '--no-color']))
                    # Only resources bearing this newly generated fixture project are removed.
                    command([*compose, 'down', '--volumes', '--remove-orphans'])
                    (output / 'manifest.json').write_text(json.dumps(metadata, indent=2))
                if failed:
                    raise RuntimeError(f'{label} failed; inspect {trial}') from failed
    print('Completed. A smoke run proves wiring/correctness only; benchmark numbers require the target host.', flush=True)

if __name__ == '__main__':
    main()
