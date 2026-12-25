import { readFileSync } from 'node:fs';
import type { JgfDocument, ModelAuthor } from '@simplearchitecture/shared';
import type { Queryable } from '../db/db.js';
import { validateImported } from '../jgf/older-types.js';
import { resolveFromRepoRoot } from '../paths.js';
import { insertNewModel } from '../storage/postgres-model-store.js';

/** The made-up sample model, also in the image (Dockerfile). */
export const demoModelPath = resolveFromRepoRoot('samples/sample-insurance.jgf.json');

/** Shown as who created the demo model: no person did. */
export const demoModelAuthor: ModelAuthor = {
  id: 'simplearchitecture',
  name: 'SimpleArchitecture',
};

export interface DemoModelLogger {
  info(details: object, message: string): void;
  error(details: object, message: string): void;
}

/** The demo model, converted and checked as an import is. Undefined when it can't be used. */
function readDemoModel(path: string): JgfDocument | undefined {
  try {
    const { document, validation } = validateImported(JSON.parse(readFileSync(path, 'utf8')));
    return validation.valid ? (document as JgfDocument) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stores the demo model, in the transaction that creates the database's tables, so a new database
 * gets it exactly once and one that is deleted stays deleted. Its custom keys become defined
 * properties, as on an import. A missing or invalid file is logged and never stops the start; a
 * database error does, and rolls back with the rest.
 */
export async function addDemoModel(
  tx: Queryable,
  log: DemoModelLogger,
  path: string = demoModelPath,
): Promise<void> {
  const document = readDemoModel(path);
  if (document === undefined) {
    log.error({}, 'demo model not added: its file is missing or not valid');
    return;
  }
  const { summary } = await insertNewModel(tx, document, demoModelAuthor);
  log.info(
    { modelId: summary.id, nodes: summary.nodeCount, edges: summary.edgeCount },
    'new database: demo model added',
  );
}
