import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { privateIPv4 } from './ownership';

export type HostResolver = (hostname: string) => Promise<string[]>;

/** The system resolver, as later requests to the owner URL use it. IPv4 only, like owner addresses. */
export const resolveHost: HostResolver = async hostname =>
  (await lookup(hostname, { family: 4, all: true })).map(entry => entry.address);

const plain = (address: string | null | undefined) => address?.replace(/^::ffff:/i, '') || undefined;

/**
 * Where a control request came from. Only a loopback connection (the instance's own gateway,
 * which overwrites the header with the peer it saw) may name another address; nothing the
 * remote caller reports about itself is used.
 */
export function controlSource(peer: string | undefined, gatewayPeer: string | null) {
  const direct = plain(peer);
  return direct === '127.0.0.1' || direct === '::1' ? plain(gatewayPeer) || direct : direct;
}

/**
 * Whether an owner URL names the caller itself. An address must equal the source. A
 * per-instance alias must resolve to it: the platform's network DNS answers for aliases, so a
 * caller cannot name another instance unless the platform maps that alias to the caller's own
 * address. The source must still be a private address, as owner addresses are. An unresolved or
 * slow alias is refused. This only decides where requests are forwarded; becoming the writer
 * still takes the ownership record on the shared volume.
 */
export async function namesSource(ownerUrl: string, source: string | undefined, resolve: HostResolver = resolveHost, timeoutMs = 1000) {
  if (!source) return false;
  const hostname = new URL(ownerUrl).hostname;
  if (isIPv4(hostname)) return hostname === source;
  if (!isIPv4(source) || !privateIPv4(source)) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      resolve(hostname),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Alias lookup exceeded deadline')), timeoutMs); }),
    ]);
    return Array.isArray(addresses) && addresses.some(address => plain(address) === source);
  } catch { return false; }
  finally { clearTimeout(timer); }
}
