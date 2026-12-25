import {
  withImportableElementKeys,
  withImportableReferences,
  withImportableRelationshipKeys,
  type AddedElementProperty,
  type AddedRelationshipProperty,
  type ApiError,
  type ChangedPropertyKey,
  type ChangedRelationshipKey,
  type DamagedModelListResponse,
  type ImportOefModelResult,
  type JgfDocument,
  type JgfValidationResult,
  type LeftOutReferences,
  type ModelListResponse,
  type ElementRejected,
  type ModelRejected,
  type ModelSummary,
  type NewModelResult,
  spaces,
  type OefMappingReport,
  type SaveModelResult,
} from '@simplearchitecture/shared';
import type {
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  onRequestAsyncHookHandler,
} from 'fastify';
import { RejectedError } from '../editing/common.js';
import { errorBody } from '../errors.js';
import { validateImported } from '../jgf/older-types.js';
import { newModelBodyLimit } from '../limits.js';
import type { ModelService } from '../models/model-service.js';
import type { OefMapping } from '../oef/mapping-config.js';
import {
  isModelId,
  ModelNotStorableError,
  ModelStoreFullError,
  ModelTooLargeError,
  ModelUnreadableError,
  type ModelStore,
} from '../storage/model-store.js';
import {
  jgfBodyLimit,
  jgfMediaTypeMessage,
  jgfMediaTypes,
  jgfTooLarge,
  oefBodyLimit,
  oefMediaTypeMessage,
  oefMediaTypes,
  registerModelBodyParsers,
  requireMediaType,
} from './body.js';
import { convertOefBody } from './exchange.js';

// Every space lists and reads models: Viewing and Modelling show them, Admin exports them.
const anySpace = { access: { space: spaces } } as const;
// Saving, importing and deleting stored models is model management: Admin only.
const admin = { access: { space: 'admin' } } as const;

export const invalidModelIdMessage = 'The model id must be a UUID.';
export const modelNotFoundMessage = 'Model not found';

interface IdParams {
  id: string;
}

/** The signed-in user. The access guard has already refused requests without a session. */
function author(request: FastifyRequest): { id: string; name: string } {
  const user = request.session?.user;
  if (!user) throw new Error('model route reached without a session');
  return { id: user.id, name: user.name };
}

function rejected(
  reply: FastifyReply,
  validation: JgfValidationResult,
  report?: OefMappingReport,
): FastifyReply {
  const count = validation.errorCount;
  const body: ModelRejected = {
    ...errorBody(
      422,
      `The model is not valid (${count} ${count === 1 ? 'error' : 'errors'}). Nothing was saved.`,
    ),
    validation,
    ...(report === undefined ? {} : { report }),
  };
  return reply.code(422).send(body);
}

/**
 * The answer when the store refuses a model (full, too large, not storable), or undefined for any
 * other error.
 */
function storeRefused(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply | undefined {
  if (error instanceof ModelStoreFullError) {
    request.log.info({ maxModels: error.maxModels }, 'model store full');
    return reply.code(409).send(errorBody(409, error.message));
  }
  if (error instanceof ModelTooLargeError) {
    request.log.info({ maxBytes: error.maxBytes }, 'model too large to store');
    return reply.code(413).send(errorBody(413, error.message));
  }
  if (error instanceof ModelNotStorableError) {
    request.log.info('model not storable');
    return reply.code(422).send(errorBody(422, error.message));
  }
  return undefined;
}

/**
 * Saves a validated model and writes the audit line (ids and counts only, never names or
 * content). Answers 409 itself when the store is full and returns undefined. With it, the
 * properties the save added from the custom keys on its relationships and on its elements, the
 * keys on its
 * relationships and elements it shortened or left out first because no key can be blank or that
 * long, and what it left out of the elements' Reference fields (each only when there were any).
 */
async function saveModel(
  request: FastifyRequest,
  reply: FastifyReply,
  store: ModelStore,
  imported: JgfDocument,
  audit: 'model-saved' | 'model-imported',
): Promise<
  | {
      model: ModelSummary;
      newProperties?: AddedRelationshipProperty[];
      newElementProperties?: AddedElementProperty[];
      changedKeys?: ChangedRelationshipKey[];
      changedElementKeys?: ChangedPropertyKey[];
      leftOutReferences?: LeftOutReferences[];
    }
  | undefined
> {
  const user = author(request);
  const keys = withImportableRelationshipKeys(imported.graph.edges ?? []);
  const elementKeys = withImportableElementKeys(imported.graph.nodes ?? {});
  // References keep only other elements of the same graph, under the keys as now stored.
  const references = withImportableReferences(elementKeys.nodes);
  const nodesChanged = elementKeys.changes.length > 0 || references.changes.length > 0;
  const document: JgfDocument =
    keys.changes.length === 0 && !nodesChanged
      ? imported
      : {
          ...imported,
          graph: {
            ...imported.graph,
            ...(keys.changes.length === 0 ? {} : { edges: keys.edges }),
            ...(nodesChanged ? { nodes: references.nodes } : {}),
          },
        };
  let model: ModelSummary;
  let newProperties: AddedRelationshipProperty[] | undefined;
  let newElementProperties: AddedElementProperty[] | undefined;
  try {
    model = await store.save(document, user, {
      onNewProperties: (added) => {
        newProperties = added;
      },
      onNewElementProperties: (added) => {
        newElementProperties = added;
      },
    });
  } catch (error) {
    if (storeRefused(request, reply, error) !== undefined) return undefined;
    throw error;
  }
  request.log.info(
    {
      audit,
      userId: user.id,
      modelId: model.id,
      nodes: model.nodeCount,
      edges: model.edgeCount,
      ...(newProperties === undefined ? {} : { newProperties: newProperties.length }),
      ...(newElementProperties === undefined
        ? {}
        : { newElementProperties: newElementProperties.length }),
      ...(keys.changes.length === 0 ? {} : { changedKeys: keys.changes.length }),
      ...(elementKeys.changes.length === 0
        ? {}
        : { changedElementKeys: elementKeys.changes.length }),
      ...(references.changes.length === 0 ? {} : { leftOutReferences: references.changes.length }),
    },
    audit === 'model-saved' ? 'model saved' : 'model imported and saved',
  );
  void reply.code(201).header('location', `/api/models/${model.id}`);
  return {
    model,
    ...(newProperties === undefined ? {} : { newProperties }),
    ...(newElementProperties === undefined ? {} : { newElementProperties }),
    ...(keys.changes.length === 0 ? {} : { changedKeys: keys.changes }),
    ...(elementKeys.changes.length === 0 ? {} : { changedElementKeys: elementKeys.changes }),
    ...(references.changes.length === 0 ? {} : { leftOutReferences: references.changes }),
  };
}

export interface ModelRouteOptions {
  store: ModelStore;
  service: ModelService;
  mapping: OefMapping;
  /** The upload budget shared by every upload route. */
  uploadLimit: onRequestAsyncHookHandler;
  /** New models per user (see rate-limit.ts). */
  newModelLimit: onRequestAsyncHookHandler;
}

/**
 * Stored models. Every space lists and reads them; only Admin creates, saves, imports and deletes
 * them. The `:id` is checked to be a UUID before the store sees it.
 *
 * Model errors (the JGF is well-formed but breaks the metamodel) get 422 with the validation
 * result: the client can show the issue list. A body that can't be parsed gets 400, a body over
 * the caps 413, and an unsupported media type 415, as on the import routes. A refused new model
 * name gets 422 with `fields`, as on the element routes.
 */
export function modelRoutes({
  store,
  service,
  mapping,
  uploadLimit,
  newModelLimit,
}: ModelRouteOptions): FastifyPluginAsync {
  return async (app) => {
    registerModelBodyParsers(app);

    app.get<{ Reply: ModelListResponse }>('/api/models', { config: anySpace }, async () => ({
      models: await store.list(),
    }));

    // Damaged or unreadable models: ids only, for Admins, so they can be deleted.
    app.get<{ Reply: DamagedModelListResponse }>(
      '/api/admin/models/damaged',
      { config: admin },
      async () => ({ models: (await store.listDamaged()).map((id) => ({ id })) }),
    );

    app.get<{ Params: IdParams; Reply: JgfDocument | ApiError }>(
      '/api/models/:id',
      { config: anySpace },
      async (request, reply) => {
        const { id } = request.params;
        if (!isModelId(id)) return reply.code(400).send(errorBody(400, invalidModelIdMessage));
        let document: JgfDocument | undefined;
        try {
          document = await store.get(id);
        } catch (error) {
          if (error instanceof ModelUnreadableError) {
            // The store has logged the id and the reason. The message is user-safe.
            return reply.code(500).send(errorBody(500, error.message));
          }
          throw error;
        }
        if (document === undefined) {
          return reply.code(404).send(errorBody(404, modelNotFoundMessage));
        }
        return document;
      },
    );

    app.post<{ Reply: SaveModelResult | ModelRejected | ApiError }>(
      '/api/models',
      {
        config: { ...admin, rateLimit: uploadLimit },
        bodyLimit: jgfBodyLimit,
        onRequest: requireMediaType(jgfMediaTypes, jgfMediaTypeMessage),
      },
      async (request, reply) => {
        const tooLarge = jgfTooLarge(request);
        if (tooLarge !== undefined) return reply.code(413).send(errorBody(413, tooLarge));
        const { document, validation } = validateImported(request.body);
        if (!validation.valid) {
          request.log.info(
            { errors: validation.errorCount, warnings: validation.warningCount },
            'model not saved: validation errors',
          );
          return rejected(reply, validation);
        }
        // Valid, so the body has the JGF shape.
        const saved = await saveModel(
          request,
          reply,
          store,
          document as JgfDocument,
          'model-saved',
        );
        return saved === undefined ? reply : { ...saved, validation };
      },
    );

    // A new, empty model. Not under `:id`, and POST /api/models takes a whole JGF document.
    app.post<{ Reply: NewModelResult | ElementRejected | ApiError }>(
      '/api/models/new',
      {
        config: { ...admin, rateLimit: newModelLimit },
        bodyLimit: newModelBodyLimit,
        onRequest: requireMediaType(jgfMediaTypes, 'Send the new model as application/json'),
      },
      async (request, reply) => {
        const user = author(request);
        let model: ModelSummary;
        try {
          model = await service.createModel(request.body, user);
        } catch (error) {
          if (error instanceof RejectedError) {
            const body: ElementRejected = {
              ...errorBody(422, error.message),
              fields: error.fields,
            };
            return reply.code(422).send(body);
          }
          const answered = storeRefused(request, reply, error);
          if (answered !== undefined) return answered;
          throw error;
        }
        // Ids only: the name is model content.
        request.log.info(
          { audit: 'model-created', userId: user.id, modelId: model.id },
          'model created',
        );
        return reply.code(201).header('location', `/api/models/${model.id}`).send({ model });
      },
    );

    app.post<{ Reply: ImportOefModelResult | ModelRejected | ApiError }>(
      '/api/models/import/oef',
      {
        config: { ...admin, rateLimit: uploadLimit },
        bodyLimit: oefBodyLimit,
        onRequest: requireMediaType(oefMediaTypes, oefMediaTypeMessage),
      },
      async (request, reply) => {
        const conversion = convertOefBody(request, reply, mapping);
        if (conversion === undefined) return reply;
        const { jgf, report, validation } = conversion;
        if (!validation.valid) {
          request.log.info(
            { errors: validation.errorCount, warnings: validation.warningCount },
            'OEF model not saved: validation errors',
          );
          return rejected(reply, validation, report);
        }
        const saved = await saveModel(request, reply, store, jgf, 'model-imported');
        return saved === undefined ? reply : { ...saved, report, validation };
      },
    );

    app.delete<{ Params: IdParams }>(
      '/api/models/:id',
      { config: admin },
      async (request, reply) => {
        const { id } = request.params;
        if (!isModelId(id)) return reply.code(400).send(errorBody(400, invalidModelIdMessage));
        const deleted = await store.delete(id);
        if (deleted === undefined) {
          return reply.code(404).send(errorBody(404, modelNotFoundMessage));
        }
        request.log.info(
          {
            audit: 'model-deleted',
            userId: author(request).id,
            modelId: deleted.id,
            ...(deleted.summary === undefined
              ? {}
              : { nodes: deleted.summary.nodeCount, edges: deleted.summary.edgeCount }),
          },
          'model deleted',
        );
        return reply.code(204).send();
      },
    );
  };
}
