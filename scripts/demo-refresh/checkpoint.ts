import type { Database } from "bun:sqlite";
import type { Receipt } from "@evumi/shared";
import { minuteMs } from "./generator";

type State = { next_minute: number; pending_json: string | null };
/** SQLite outbox retains the exact receipt identities and sequences across retries. */
export class DemoCheckpoint {
  constructor(private db: Database, private siteId: string, start: number) {
    db.exec(`CREATE TABLE IF NOT EXISTS demo_refresh_state (
      site_id TEXT PRIMARY KEY REFERENCES sites(id), next_minute INTEGER NOT NULL, pending_json TEXT
    )`);
    db.query("INSERT OR IGNORE INTO demo_refresh_state(site_id,next_minute) VALUES (?,?)").run(siteId, start);
  }
  state() { return this.db.query<State, [string]>("SELECT next_minute,pending_json FROM demo_refresh_state WHERE site_id=?").get(this.siteId)!; }
  prepare(generate: (minute: number) => Receipt[]) {
    return this.db.transaction(() => {
      const state = this.state();
      if (state.pending_json) return { minute: state.next_minute, events: JSON.parse(state.pending_json) as Receipt[] };
      const events = generate(state.next_minute);
      if (events.length) {
        const end = this.db.query<{ value: number }, [number]>("UPDATE counters SET value=value+? WHERE name='ingress' RETURNING value").get(events.length)!.value;
        events.forEach((e, i) => { e.sequence = String(end - events.length + i + 1); });
      }
      this.db.query("UPDATE demo_refresh_state SET pending_json=? WHERE site_id=?").run(JSON.stringify(events), this.siteId);
      return { minute: state.next_minute, events };
    }).immediate();
  }
  complete(minute: number, eventCount: number) {
    this.db.transaction(() => {
      const changed = this.db.query("UPDATE demo_refresh_state SET next_minute=?,pending_json=NULL WHERE site_id=? AND next_minute=? AND pending_json IS NOT NULL")
        .run(minute + minuteMs, this.siteId, minute).changes;
      if (changed) this.db.query("UPDATE demo_datasets SET event_count=event_count+? WHERE site_id=?").run(eventCount, this.siteId);
    }).immediate();
  }
}
