import { Elysia } from 'elysia';
import { BotQueue, IngestQueue } from '@evumi/queue';
import { HttpError, type config } from '@evumi/shared';
import { RuntimeCleanupError } from '@evumi/shared/runtime-cleanup';
import { API_PREFIX, eventHeaders, isEventPath } from './constants';
import { corsPolicy } from './middleware/cors';
import { assetsModule, parseCustomScriptPath } from './module/assets';
import { ingestModule, parseCustomEventPath } from './module/ingest';
import { remoteIntakeDirectory } from './services/intake-directory';
import type { IngestDependencies } from './services/ingest';
import { readiness, type ReadinessOptions } from './services/readiness';
import { createAgentClassifier } from './services/ua-classifier';
import { version } from '../../../package.json';

const noStore = { 'cache-control': 'no-store' };

export type IntakeCustomPaths = {
  customEventPath?: string | null;
  customScriptPath?: string | null;
};

function matchesEventPath(pathname: string, customEvent: string | null) {
  return (
    isEventPath(pathname) ||
    (customEvent !== null &&
      (pathname === customEvent || pathname === `${customEvent}/`))
  );
}

/** The only requests a replica answers; everything else is 404, never relayed. */
export function intakeRoute(
  method: string,
  pathname: string,
  custom?: IntakeCustomPaths,
) {
  const customEvent =
    custom?.customEventPath !== undefined
      ? parseCustomEventPath(custom.customEventPath ?? undefined)
      : parseCustomEventPath(process.env.CUSTOM_EVENT_PATH);
  const customScript =
    custom?.customScriptPath !== undefined
      ? parseCustomScriptPath(custom.customScriptPath ?? undefined)
      : parseCustomScriptPath(process.env.CUSTOM_SCRIPT_PATH);
  if (matchesEventPath(pathname, customEvent)) {
    return method === 'POST' || method === 'OPTIONS';
  }
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (
    customScript !== null &&
    pathname.startsWith(`${customScript}/`) &&
    pathname.length > customScript.length + 1 &&
    !pathname.slice(customScript.length + 1).includes('/')
  ) {
    return true;
  }
  return /^\/(js|sdk)\/[^/]+$/.test(pathname) || ['/health/live', '/health/ready', '/_evumi/ready'].includes(pathname);
}

export type IntakeOptions = Omit<IngestDependencies, 'source'> & {
  queue: IngestDependencies['queue'] & { health(connectMs?: number): Promise<unknown> };
  directory: Pick<ReturnType<typeof remoteIntakeDirectory>, 'load' | 'ready'>;
  readiness?: Pick<ReadinessOptions, 'deadlineMs' | 'log'>;
  customEventPath?: string;
  customScriptPath?: string;
};

/**
 * Event intake on a replica that does not hold the lease: POST /api/event, tracker assets and
 * readiness, answered locally so visitors are never relayed across regions to the writer.
 */
export function createIntakeHandler(options: IntakeOptions) {
  const customEventPath = parseCustomEventPath(
    options.customEventPath !== undefined
      ? options.customEventPath
      : process.env.CUSTOM_EVENT_PATH,
  );
  const customScriptPath = parseCustomScriptPath(
    options.customScriptPath !== undefined
      ? options.customScriptPath
      : process.env.CUSTOM_SCRIPT_PATH,
  );
  const customPaths: IntakeCustomPaths = { customEventPath, customScriptPath };
  const ready = readiness({ role: 'intake', queue: options.queue, directory: options.directory, ...options.readiness });
  const app = new Elysia({ name: 'evumi-intake', systemRouter: false })
    .use(corsPolicy(options.config.appUrl))
    // The app's error handler pulls in the control database; intake only needs HttpError mapping.
    .onError({ as: 'global' }, ({ error, code, set, request }) => {
      const resolved = error instanceof HttpError ? error : error instanceof Error && error.cause instanceof HttpError ? error.cause : error;
      const pathname = new URL(request.url).pathname;
      const isEvent = matchesEventPath(pathname, customEventPath);
      if (isEvent) Object.assign(set.headers, eventHeaders);
      set.status = resolved instanceof HttpError ? resolved.status : code === 'PARSE' || code === 'VALIDATION' ? 400 : code === 'NOT_FOUND' ? 404 : 500;
      if (isEvent && set.status === 503) set.headers['retry-after'] = '1';
      return { error: resolved instanceof HttpError ? resolved.message : code === 'NOT_FOUND' ? 'Route not found' : 'Request could not be completed' };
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
    .use(assetsModule({ customScriptPath: customScriptPath ?? "" }))
    .use(new Elysia({ name: 'evumi-intake-api', prefix: API_PREFIX })
      .use(ingestModule({ ...options, source: options.directory.load }, { customEventPath: customEventPath ?? "" })));
  return (request: Request): Promise<Response> | Response => intakeRoute(request.method, new URL(request.url).pathname, customPaths)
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
