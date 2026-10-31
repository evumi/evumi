import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlDatabase, schema } from './index';

test('closing an owner invalidates retained ORM statements before another writer opens', () => {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-sqlite-owner-'));
  const path = join(directory, 'control.sqlite');
  let db: ControlDatabase | undefined;
  const retained: { all(): unknown }[] = [];
  try {
    for (let turn = 1; turn <= 12; turn++) {
      db = new ControlDatabase(path);
      const query = db.orm.select().from(schema.user).prepare();
      expect(query.all()).toEqual([]);
      retained.push(query);
      expect(db.nextSequence()).toBe(String(turn));
      db.close(); db = undefined;
      for (const previous of retained) expect(() => previous.all()).toThrow();
    }
    db = new ControlDatabase(path);
    expect(db.nextSequence()).toBe('13');
    expect(db.sqlite.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally { db?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('owner cleanup accepts manually finalized queries and repeated close', () => {
  const db = new ControlDatabase(':memory:');
  const query = db.sqlite.prepare('SELECT 1');
  query.finalize();
  expect(() => db.close()).not.toThrow();
  expect(() => db.close()).not.toThrow();
});

test('collecting ORM wrappers does not leave native statements behind at close', async () => {
  const db = new ControlDatabase(':memory:');
  for (let i = 0; i < 100; i++) db.orm.select().from(schema.user).all();
  await Bun.sleep(0);
  Bun.gc(true);
  await Bun.sleep(0);
  expect(() => db.close()).not.toThrow();
});
