import { config } from "@evumi/shared";
import { createApp } from "./server";
import { createRuntime } from "./runtime";
import { webModule } from "./module/web";

const cfg = config();
const runtime = createRuntime(cfg);
let getPeer: (request: Request) => string | undefined = () => undefined;
const app = createApp({
  ...runtime.services,
  getPeer: (request) => getPeer(request),
}).use(await webModule());
app.listen({
  port: cfg.port,
  hostname: process.env.BIND_HOST || "127.0.0.1",
  maxRequestBodySize: 512 * 1024 * 1024,
  idleTimeout: 60,
});
getPeer = (request) => app.server?.requestIP(request)?.address;
runtime.start();
console.log(`Evumi app listening on ${cfg.port}`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.stop();
  await runtime.close();
}
process.on("SIGTERM", () => {
  void stop();
});
process.on("SIGINT", () => {
  void stop();
});
