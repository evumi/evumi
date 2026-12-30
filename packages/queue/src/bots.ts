import { HttpError, type BotReceipt } from "@evumi/shared";
import { IngestQueue, ingestWorker } from "./teams";
import { connected, redis } from "./index";

const prefix = "evumi-bots-v1";
const backpressureTtlMs = 5_000;
export const BOT_QUEUE_CAPACITY = 32;
const options = {
  namespace: prefix,
  legacyName: `${prefix}-legacy`,
  partitions: 1,
  capacity: BOT_QUEUE_CAPACITY,
  flushMs: 1000,
  maxBatchEvents: 64,
  maxBatchBytes: 65536,
  maxPending: 1024,
  removeCompleted: true,
};

/** Small diagnostic queues per team. Saturation never rejects a human event. */
export class BotQueue {
  private connection;
  private queue;
  private pending = 0;
  private checkAt = 0;
  private memoryPaused = false;
  private estimatedPending = 0;
  private inFlightDelta = 0;
  private refreshCommitted = 0;
  private refreshing?: Promise<void>;
  private checkIntervalMs: number;
  constructor(url: string, namespace = prefix, checkIntervalMs = backpressureTtlMs) {
    this.checkIntervalMs = checkIntervalMs;
    this.connection = redis(url);
    this.connection.on("error", () => {});
    this.queue = new IngestQueue<BotReceipt>(url, {
      ...options,
      namespace,
      legacyName: `${namespace}-legacy`,
      beforeAppend: async (batchCount = 1) => {
        await this.checkBackpressure(batchCount);
      },
      afterAppend: (batchCount, committed) => {
        this.completeAppend(batchCount, committed);
      },
    });
  }
  private async refreshBackpressure() {
    this.refreshing ??= (async () => {
      this.refreshCommitted = 0;
      await connected(this.connection);
      const [memory, pending] = await Promise.all([
        this.connection.info("memory"),
        this.queue.pendingCount(),
      ]);
      const used = Number(memory.match(/\r?\nused_memory:(\d+)/)?.[1]);
      const maximum = Number(memory.match(/\r?\nmaxmemory:(\d+)/)?.[1]);
      // Leave at least half of configured Redis capacity for normal ingestion.
      this.memoryPaused = !!(maximum && used >= maximum * 0.5);
      // Include batches that committed while pendingCount() was in flight; inFlightDelta
      // remains separate so concurrent appends are never dropped on refresh.
      this.estimatedPending = pending + this.refreshCommitted;
      this.checkAt = Date.now();
    })().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }
  private async checkBackpressure(batchCount: number) {
    if (!this.checkAt || Date.now() - this.checkAt >= this.checkIntervalMs)
      await this.refreshBackpressure();
    if (this.memoryPaused)
      throw new HttpError(503, "Bot buffer paused");
    if (this.estimatedPending + this.inFlightDelta + batchCount > 128)
      throw new HttpError(503, "Bot buffer full");
    this.inFlightDelta += batchCount;
  }
  private completeAppend(batchCount: number, committed: boolean) {
    this.inFlightDelta = Math.max(0, this.inFlightDelta - batchCount);
    if (committed) {
      this.estimatedPending += batchCount;
      if (this.refreshing) this.refreshCommitted += batchCount;
    }
  }
  async enqueue(events: BotReceipt[]) {
    if (!events.length) return true;
    if (this.pending >= 64) return false;
    this.pending++;
    try {
      // Hand the full batch to OrderedIngestQueue once so flush() splits by count (64)
      // and maxBatchBytes (64 KiB), flushes bursts immediately without a 1s tail stall,
      // and commits every resulting job atomically in one transaction.
      await this.queue.enqueue(events);
      return true;
    } catch {
      return false;
    } finally {
      // Diagnostic capture is explicitly best effort.
      this.pending--;
    }
  }
  status() {
    return this.queue.status();
  }
  teamStatus(teamId: string) {
    return this.queue.teamStatus(teamId);
  }
  retryFailed(teamId?: string) {
    return this.queue.retryFailed(teamId);
  }
  async close() {
    await this.queue.close();
    this.connection.disconnect();
  }
  abort() {
    this.queue.abort();
    this.connection.disconnect();
  }
}

export function botWorker(
  url: string,
  consume: (
    batch: import("@evumi/shared").QueueBatch<BotReceipt>,
  ) => Promise<unknown>,
  normalPending: () => Promise<boolean>,
  namespace = prefix,
) {
  return ingestWorker<BotReceipt>(
    url,
    async (batch) => {
      if (await normalPending())
        throw new HttpError(503, "Normal traffic has priority");
      // Old diagnostics may expire; normal events never use this retention policy.
      const cutoff = Date.now() - 30 * 86400000;
      return consume({
        ...batch,
        events: batch.events.filter((e) => e.receivedAt >= cutoff),
      });
    },
    {
      ...options,
      namespace,
      legacyName: `${namespace}-legacy`,
      maxWorkers: 1,
      pollMs: 2000,
      retryDelay: 1000,
    },
  );
}
