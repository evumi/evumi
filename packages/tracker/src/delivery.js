// Source-only bridge so tests run the real overlay; build.ts bundles it into dist/delivery.js.
export { createDelivery, DELIVERY_TTL } from "../../tracker-assets/src/reliable-transport.ts";
