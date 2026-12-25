import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import type { JgfDocument } from '@simplearchitecture/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadMigrations, migrate } from '../src/db/migrate.js';
import { prepareDatabase, type DatabaseLogger } from '../src/db/service.js';
import { addDemoModel, demoModelAuthor, demoModelPath } from '../src/models/demo-model.js';
import { PostgresModelStore } from '../src/storage/postgres-model-store.js';
import { pgliteDb, type TestDb } from './pglite.js';

// A new database starts with the made-up sample model, once.
const all = loadMigrations();
const sample = JSON.parse(readFileSync(demoModelPath, 'utf8')) as JgfDocument;

let db: TestDb;
let logged: { level: string; details: object; message: string }[];
let log: DatabaseLogger;

beforeEach(() => {
  db = pgliteDb(new PGlite());
  logged = [];
  const at = (level: string) => (details: object, message: string) => {
    logged.push({ level, details, message });
  };
  log = { info: at('info'), warn: at('warn'), error: at('error') };
});

afterEach(async () => {
  await db.close();
});

const openStore = () => PostgresModelStore.open(db, { log });

describe('a new database', () => {
  it('gets the demo model, whole and valid, with its custom keys as properties', async () => {
    expect(await prepareDatabase(db, all, log)).toBe(all.length);

    const store = await openStore();
    const [model, ...others] = await store.list();
    expect(others).toEqual([]);
    expect(await store.listDamaged()).toEqual([]);
    expect(model).toMatchObject({
      name: sample.graph.label,
      createdBy: demoModelAuthor,
      nodeCount: Object.keys(sample.graph.nodes ?? {}).length,
      edgeCount: sample.graph.edges?.length,
    });
    const stored = await store.get(model?.id ?? '');
    expect(stored?.graph.nodes).toEqual(sample.graph.nodes);

    const elementKeys = await db.query<{ key: string }>('select key from element_properties');
    expect(elementKeys.map((row) => row.key)).toContain('hosting');
    const relationshipKeys = await db.query<{ key: string }>(
      'select key from relationship_properties',
    );
    expect(relationshipKeys.map((row) => row.key)).toContain('protocol');
    // Ids and counts only, never the model's name.
    expect(logged).toEqual([
      {
        level: 'info',
        details: { modelId: model?.id, nodes: model?.nodeCount, edges: model?.edgeCount },
        message: 'new database: demo model added',
      },
    ]);
  });

  it('gets it once: a later start adds no second one, nor a deleted one again', async () => {
    await prepareDatabase(db, all, log);
    expect(await prepareDatabase(db, all, log)).toBe(0);
    const store = await openStore();
    const [model, ...others] = await store.list();
    expect(others).toEqual([]);

    await store.delete(model?.id ?? '');
    await prepareDatabase(db, all, log);
    expect(await store.list()).toEqual([]);
  });

  it('gets one when several API processes start at once', async () => {
    await Promise.all([1, 2, 3].map(() => prepareDatabase(db, all, log)));
    expect(await (await openStore()).list()).toHaveLength(1);
  });

  it('starts without it when its file is missing or not valid', async () => {
    const notAModel = new URL('../package.json', import.meta.url).pathname;
    for (const path of ['/made-up/no-such-file.json', notAModel]) {
      await migrate(db, all);
      await db.transaction((tx) => addDemoModel(tx, log, path));
    }
    expect(await db.query('select id from models')).toEqual([]);
    expect(logged.map(({ level }) => level)).toEqual(['error', 'error']);
  });

  it('rolls back whole when adding it fails, so the next start tries again', async () => {
    const failing = () => Promise.reject(new Error('made-up failure'));
    await expect(migrate(db, all, undefined, failing)).rejects.toThrow('made-up failure');
    expect(await prepareDatabase(db, all, log)).toBe(all.length);
    expect(await (await openStore()).list()).toHaveLength(1);
  });
});

describe('an existing database', () => {
  it('gets no demo model on an upgrade, even with no models in it', async () => {
    await migrate(db, all.slice(0, -1));
    expect(await prepareDatabase(db, all, log)).toBe(1);
    expect(await db.query('select id from models')).toEqual([]);
  });
});
