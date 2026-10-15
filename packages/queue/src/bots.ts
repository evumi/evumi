import { HttpError, type BotReceipt } from "@evumi/shared";
import { IngestQueue, ingestWorker } from "./teams";
import { redis } from "./index";

const prefix = "evumi-bots-v1";
const options = {
  namespace: prefix,
  legacyName: `${prefix}-legacy`,
  partitions: 1,
  capacity: 8,
  flushMs: 1000,
  maxBatchBytes: 16384,
  removeCompleted: true,
};

/** Small diagnostic queues per team. Saturation never rejects a human event. */
export class BotQueue {
  private connection;
  private queue;
  private pending = 0;
  constructor(url: string, namespace = prefix) {
    this.connection = redis(url);
    this.connection.on("error", () => {});
    this.queue = new IngestQueue<BotReceipt>(url, {
      ...options,
      namespace,
      legacyName: `${namespace}-legacy`,
      beforeAppend: async () => {
        const memory = await this.connection.info("memory");
        const used = Number(memory.match(/\r?\nused_memory:(\d+)/)?.[1]);
        const maximum = Number(memory.match(/\r?\nmaxmemory:(\d+)/)?.[1]);
        // Leave at least half of configured Redis capacity for normal ingestion.
        if (maximum && used >= maximum * 0.5)
          throw new HttpError(503, "Bot buffer paused");
        if ((await this.queue.status()).pending >= 128)
          throw new HttpError(503, "Bot buffer full");
      },
    });
  }
  async enqueue(events: BotReceipt[]) {
    if (this.pending >= 64) return false;
    this.pending++;
    try {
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
