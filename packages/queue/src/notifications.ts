import { Queue, Worker } from "bullmq";
import { abortWorker, redis } from "./index";

/** IDs only. SQLite remains the durable outbox; queue replay is safe after Redis loss. */
export class NotificationQueue {
  private connection;
  private queue;
  private worker?: Worker<{ id: string }>;
  private workerConnection?: ReturnType<typeof redis>;
  constructor(
    private url: string,
    readonly name = "evumi-notifications-v1",
  ) {
    this.connection = redis(url);
    this.connection.on("error", () => {});
    this.queue = new Queue<{ id: string }>(name, {
      connection: this.connection,
    });
    this.queue.on("error", () => {});
  }
  async enqueue(id: string) {
    await this.queue.add(
      "deliver",
      { id },
      { jobId: id, removeOnComplete: true, removeOnFail: true, attempts: 1 },
    );
  }
  start(consume: (id: string) => Promise<void>) {
    if (this.worker) return;
    this.workerConnection = redis(this.url, true);
    this.workerConnection.on("error", () => {});
    this.worker = new Worker<{ id: string }>(
      this.name,
      (job) => consume(job.data.id),
      {
        connection: this.workerConnection,
        concurrency: 2,
        lockDuration: 60000,
      },
    );
    this.worker.on("error", () => {});
  }
  async close() {
    await this.worker?.close();
    await this.queue.close();
    this.connection.disconnect();
    this.workerConnection?.disconnect();
  }
  abort() {
    abortWorker(this.worker);
    this.connection.disconnect();
    this.workerConnection?.disconnect();
  }
}
