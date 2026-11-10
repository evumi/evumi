export {};
const { prepareGeoIPCache } = await import('./storage/geoip-cache');
await prepareGeoIPCache();
await import("./app");
