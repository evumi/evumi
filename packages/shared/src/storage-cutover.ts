import { objectStoreFromEnv, type ObjectStore } from './object-store';
import { validCutoverID, type CutoverOptions } from './cutover';
import { sameOwner, validOwner, type Owner } from './ownership';

type Grant = { id: string; component: string; target: Owner };

/** The gate lives with the migrated data, so Redis resets cannot resurrect the local source. */
export class StorageCutover {
  private admitted = false;
  constructor(readonly store: ObjectStore, readonly id: string, readonly component: 'app' | 'analytics') {
    if (!validCutoverID(id)) throw new Error('Invalid storage cutover ID');
  }
  private key() { return this.store.key('cutovers', this.id, this.component + '.json'); }
  private async grant(): Promise<Grant | undefined> {
    const file = this.store.client.file(this.key());
    if (!await file.exists()) return;
    const grant = JSON.parse(await file.text()) as Grant;
    if (grant.id !== this.id || grant.component !== this.component || !validOwner(grant.target)) throw new Error('Invalid cutover grant');
    return grant;
  }
  async canAcquire() {
    if (!this.admitted) this.admitted = !!await this.grant();
    return this.admitted;
  }
  async claimInitial() {
    if (!await this.canAcquire()) return false;
    const url = this.store.client.presign(this.key() + '.claimed', { method: 'PUT', expiresIn: 60 });
    const response = await fetch(url, {
      method: 'PUT', body: JSON.stringify({ id: this.id, component: this.component }), redirect: 'error', signal: AbortSignal.timeout(2000),
      headers: { 'content-type': 'application/json', 'if-none-match': '*' },
    });
    await response.body?.cancel();
    if (response.status === 412) return false;
    if (!response.ok) throw new Error('Initial admission proof unavailable');
    return true;
  }
  async assertPreparing() {
    if (await this.grant()) throw new Error('The migration target has already been admitted');
  }
  async publish(target: Owner) {
    const value: Grant = { id: this.id, component: this.component, target };
    const url = this.store.client.presign(this.key(), { method: 'PUT', expiresIn: 60 });
    const response = await fetch(url, {
      method: 'PUT', body: JSON.stringify(value), redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'if-none-match': '*' },
    });
    await response.body?.cancel();
    if (response.ok) return;
    if (response.status === 412 && sameOwner((await this.grant())?.target, target)) return;
    throw new Error('Cutover admission could not be published');
  }
  source(secret: string): CutoverOptions {
    return { id: this.id, secret, publish: target => this.publish(target) };
  }
}

export function storageCutoverFromEnv(component: 'app' | 'analytics', env: Record<string, string | undefined> = process.env) {
  if (!env.EVUMI_CUTOVER_ID) return;
  const store = objectStoreFromEnv(env);
  if (!store) throw new Error('Storage cutover requires object storage');
  return new StorageCutover(store, env.EVUMI_CUTOVER_ID, component);
}
