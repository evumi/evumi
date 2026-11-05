import { Window } from "happy-dom";

const window = new Window({ url: "https://host.example.test/reports" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
const globals = globalThis as unknown as Record<string, unknown>;

globals.window = window;
for (const key of [
  "document",
  "navigator",
  "location",
  "history",
  "DocumentFragment",
  "HTMLElement",
  "HTMLSelectElement",
  "HTMLInputElement",
  "Element",
  "Node",
  "NodeFilter",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "CustomEvent",
  "getComputedStyle",
  "MutationObserver",
] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: Reflect.get(window, key) });
}
globals.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globals.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
globals.IS_REACT_ACT_ENVIRONMENT = true;
