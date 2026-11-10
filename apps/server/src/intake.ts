import { Elysia } from 'elysia';
import { BotQueue, IngestQueue } from '@evumi/queue';
import { HttpError, type config } from '@evumi/shared';
import { RuntimeCleanupError } from '@evumi/shared/runtime-cleanup';
import { API_PREFIX, eventHeaders, isEventPath } from './constants';
import { corsPolicy } from './middleware/cors';
import { assetsModule } from './module/assets';
import { ingestModule } from './module/ingest';
import { remoteIntakeDirectory } from './services/intake-directory';
import type { IngestDependencies } from './services/ingest';
import { readiness, type ReadinessOptions } from './services/readiness';
import { createAgentClassifier } from './services/ua-classifier';
import { version } from '../../../package.json';

const noStore = { 'cache-control': 'no-store' };

/** The only requests a replica answers; everything else is 404, never relayed. */
export function intakeRoute(method: string, pathname: string) {
  if (isEventPath(pathname)) return method === 'POST' || method === 'OPTIONS';
  if (method !== 'GET' && method !== 'HEAD') return false;
  return /^\/(js|sdk)\/[^/]+$/.test(pathname) || ['/health/live', '/health/ready', '/_evumi/ready'].includes(pathname);
}

export type IntakeOptions = Omit<IngestDependencies, 'source'> & {
  queue: IngestDependencies['queue'] & { health(connectMs?: number): Promise<unknown> };
  directory: Pick<ReturnType<typeof remoteIntakeDirectory>, 'load' | 'ready'>;
  readiness?: Pick<ReadinessOptions, 'deadlineMs' | 'log'>;
};

/**
 * Event intake on a replica that does not hold the lease: POST /api/event, tracker assets and
 * readiness, answered locally so visitors are never relayed across regions to the writer.
 */
export function createIntakeHandler(options: IntakeOptions) {
  const ready = readiness({ role: 'intake', queue: options.queue, directory: options.directory, ...options.readiness });
  const app = new Elysia({ name: 'evumi-intake', aot: false })
    .use(corsPolicy(options.config.appUrl))
    // The app's error handler pulls in the control database; intake only needs HttpError mapping.
    .onError({ as: 'global' }, ({ error, code, set, request }) => {
      if (isEventPath(new URL(request.url).pathname)) Object.assign(set.headers, eventHeaders);
      set.status = error instanceof HttpError ? error.status : code === 'PARSE' || code === 'VALIDATION' ? 400 : code === 'NOT_FOUND' ? 404 : 500;
      if (isEventPath(new URL(request.url).pathname) && set.status === 503) set.headers['retry-after'] = '1';
      return { error: error instanceof HttpError ? error.message : code === 'NOT_FOUND' ? 'Route not found' : 'Request could not be completed' };
    })
    .get('/health/live', () => ({ status: 'ok', service: 'evumi', role: 'intake', version }))
    .get('/health/ready', async ({ set }) => {
      const result = await ready();
      if (result.ready) return { status: 'ready', role: 'intake' };
      set.status = 503;
      return { status: 'not-ready', role: 'intake', reason: result.reason };
    })
    .get('/_evumi/ready', async () => {
      const ok = (await ready()).ready;
      return new Response(ok ? 'ok' : 'not ready', { status: ok ? 200 : 503, headers: noStore });
    })
    .use(assetsModule())
    .use(new Elysia({ name: 'evumi-intake-api', prefix: API_PREFIX, aot: false })
      .use(ingestModule({ ...options, source: options.directory.load })));
  return (request: Request): Promise<Response> | Response => intakeRoute(request.method, new URL(request.url).pathname)
    ? app.handle(request)
    : new Response('Not found', { status: 404, headers: noStore });
}

/** Intake resources for a non-holder: Redis connections and the classifier, no SQLite or data paths. */
export function createIntakeRuntime(cfg: ReturnType<typeof config>, getPeer: (request: Request) => string | undefined,
  primaryUrl: string | (() => string | undefined) = process.env.EVUMI_PRIMARY_URL || '', primaryEpoch?: () => number | undefined) {
  const directory = remoteIntakeDirectory({ primaryUrl, primaryEpoch, secret: cfg.internalSecret });
  const allocated: { close(): void | Promise<void> }[] = [];
  const own = <T extends { close(): void | Promise<void> }>(value: T): T => { allocated.push(value); return value; };
  const queue = own(new IngestQueue(cfg.redisUrl));
  const bots = own(new BotQueue(cfg.redisUrl));
  const classifier = own(createAgentClassifier());
  return {
    handler: createIntakeHandler({ config: cfg, queue, bots, classifier, getPeer, directory }),
    async close() {
      let incomplete = false;
      for (const resource of allocated.reverse()) { try { await resource.close(); } catch { incomplete = true; } }
      if (incomplete) throw new RuntimeCleanupError();
    },
  };
}
