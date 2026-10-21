import { test, expect } from "bun:test";
import { NotificationQueue } from "./notifications";
import { redis } from "./index";

const url = process.env.EVUMI_QUEUE_TEST_REDIS;
if (url && !/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/\d+$/.test(url))
  throw new Error("Local isolated Redis URL required");
test.skipIf(!url)(
  "notification queue carries IDs only and replays durable IDs after a worker restart",
  async () => {
    const name = `evumi-notification-test-${crypto.randomUUID()}`;
    const connection = redis(url!);
    const first = new NotificationQueue(url!, name);
    const id = crypto.randomUUID();
    try {
      await first.enqueue(id);
      await first.enqueue(id);
      const stored = await connection.hget(`bull:${name}:${id}`, "data");
      expect(JSON.parse(stored!)).toEqual({ id });
      expect(await connection.llen(`bull:${name}:wait`)).toBe(1);
    } finally {
      await first.close();
    }
    const second = new NotificationQueue(url!, name);
    let consumed = "";
    try {
      second.start(async (value) => {
        consumed = value;
      });
      const end = Date.now() + 5000;
      while (!consumed && Date.now() < end) await Bun.sleep(20);
      expect(consumed).toBe(id);
    } finally {
      await second.close();
      const keys = await connection.keys(`bull:${name}:*`);
      if (keys.length) await connection.del(...keys);
      connection.disconnect();
    }
  },
);
