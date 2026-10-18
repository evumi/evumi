// Child process for createAgentClassifier. It runs the unbounded regex rules so the
// collector's event loop never does; the parent SIGKILLs it after a timeout. It
// never logs, so User-Agent strings cannot reach logs from here.
import { classifyAgent } from "./bot-rules";

classifyAgent("Mozilla/5.0"); // Compile the rule sets before reporting ready.
const parent = process.ppid;
process.on("message", (message: { id?: unknown; ua?: unknown }) => {
  if (typeof message?.id !== "number" || typeof message.ua !== "string") return;
  process.send!({ id: message.id, result: classifyAgent(message.ua) });
});
process.on("disconnect", () => process.exit(0));
// Backup for platforms that do not report a closed IPC channel.
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 1000).unref();
process.send!({ ready: true });
