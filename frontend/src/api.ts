import {
  isHexColour,
  isRole,
  isLogLevelName,
  roles,
  validProductTitle,
  type AboutResponse,
  type ApiError,
  type Branding,
  type LogoMediaType,
} from '@simplearchitecture/shared';
import type {
  ChangePasswordRequest,
  LocalSignInRequest,
  FirstPasswordResult,
  LocalSignInResult,
  LocalUser,
  LocalUserList,
  LocalUserResult,
  NewLocalUserRequest,
  NewLocalUserResult,
  SignInMethodResponse,
  SsoOffRequest,
  SsoOnRequest,
  SsoOnResult,
  SsoProviderSettings,
  SsoSettings,
  SsoTestRequest,
  SsoTestResult,
  SsoUsableTest,
  UpdateLocalUserRequest,
  AdminConnectedApp,
  AdminConnectedAppList,
  AdminDisconnectResult,
  AgentDecision,
  AgentDecisionResult,
  AgentRequest,
  AutonomousAgent,
  AutonomousAgentBlock,
  AutonomousAgentList,
  ConnectedApp,
  ConnectedAppList,
  DamagedModelListResponse,
  DeletedElementResult,
  DeletedRelationshipResult,
  ElementChangeResult,
  NewRelationshipRequest,
  RelationshipChangeResult,
  UpdateRelationshipRequest,
  NewElementRequest,
  UpdateElementRequest,
  DatabaseStatus,
  DatabaseTestResult,
  LogEntry,
  LogLevelName,
  LogsResponse,
  DeletedRelationshipPropertyResult,
  ElementPropertyDefinition,
  ElementPropertyUsage,
  NewElementPropertyRequest,
  NewRelationshipPropertyRequest,
  PropertyList,
  RelationshipPropertyDefinition,
  RelationshipPropertyUsage,
  UpdateElementPropertyRequest,
  UpdateRelationshipPropertyRequest,
  ImportOefModelResult,
  SaveModelResult,
  JgfDocument,
  ModelListResponse,
  ModelRejected,
  ModelSummary,
  NewModelRequest,
  NewModelResult,
  MoveViewRequest,
  NewViewRequest,
  RenamedViewFolderResult,
  RenameViewFolderRequest,
  RenameViewRequest,
  ReplaceViewContentsRequest,
  ReplaceViewLayoutRequest,
  StoredView,
  ViewCardLayout,
  ViewLineRoute,
  ViewSummary,
} from '@simplearchitecture/shared';

/**
 * Calls to the API. The session cookie is httpOnly and sent by the browser; nothing here sees or
 * stores a token. Non-GET requests are same-origin fetches, so the browser sends the Origin
 * header the API's CSRF check needs.
 */

/** A failed API call. `status` 0 means the server couldn't be reached. */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The parsed error body, when there was one (e.g. a 422 with the validation result). */
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

function isApiError(value: unknown): value is ApiError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<ApiError>).statusCode === 'number' &&
    typeof (value as Partial<ApiError>).message === 'string'
  );
}

type SessionListener = () => void;
const sessionListeners = new Set<SessionListener>();

/** Called when an API call answers 401: the session ended (timed out or signed out elsewhere). */
export function onSessionEnded(listener: SessionListener): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

interface RequestOptions extends RequestInit {
  /** Handle 401 here instead of telling the shell the session ended. */
  ownSessionHandling?: boolean;
}

async function request(url: string, options: RequestOptions = {}): Promise<Response> {
  const { ownSessionHandling, ...init } = options;
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  let response: Response;
  try {
    response = await fetch(url, { ...init, credentials: 'same-origin', headers });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiRequestError(0, "The server can't be reached.");
  }
  if (response.ok) return response;

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (response.status === 401 && ownSessionHandling !== true) {
    for (const listener of sessionListeners) listener();
  }
  const message = isApiError(body) ? body.message : response.statusText || 'Request failed';
  throw new ApiRequestError(response.status, message, body);
}

async function json(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new ApiRequestError(response.status, 'The server sent an unreadable answer.');
  }
}

function isModelSummary(value: unknown): value is ModelSummary {
  if (typeof value !== 'object' || value === null) return false;
  const model = value as Partial<Record<keyof ModelSummary, unknown>>;
  return (
    typeof model.id === 'string' &&
    typeof model.name === 'string' &&
    typeof model.createdAt === 'string' &&
    typeof model.nodeCount === 'number' &&
    typeof model.edgeCount === 'number' &&
    typeof model.createdBy === 'object' &&
    model.createdBy !== null &&
    typeof (model.createdBy as { name?: unknown }).name === 'string'
  );
}

/** GET /api/models: every stored model, newest first. Any other field is ignored. */
export async function listModels(signal?: AbortSignal): Promise<ModelListResponse> {
  const body = await json(await request('/api/models', signal ? { signal } : {}));
  const list = body as Partial<ModelListResponse> | null;
  const models = list?.models;
  if (!Array.isArray(models) || !models.every(isModelSummary)) {
    throw new ApiRequestError(200, 'The server sent an unexpected model list.');
  }
  return { models };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The shape the explorer relies on: nodes an object of objects, edges a list of objects.
 * The server validates stored models fully; this keeps a broken answer from reaching the page.
 */
function isJgfShape(graph: unknown): boolean {
  if (!isObject(graph)) return false;
  const { nodes, edges } = graph;
  if (nodes !== undefined && !(isObject(nodes) && Object.values(nodes).every(isObject))) {
    return false;
  }
  return edges === undefined || (Array.isArray(edges) && edges.every(isObject));
}

/** GET /api/models/:id: one stored model as JGF. */
export async function getModel(id: string, signal?: AbortSignal): Promise<JgfDocument> {
  const response = await request(`/api/models/${encodeURIComponent(id)}`, signal ? { signal } : {});
  const body = await json(response);
  const graph: unknown = (body as { graph?: unknown } | null)?.graph;
  if (!isJgfShape(graph)) {
    throw new ApiRequestError(200, 'The server sent an unexpected model.');
  }
  return body as JgfDocument;
}

/**
 * POST /api/models/import/oef. Throws ApiRequestError on failure; a 422 carries the
 * `ModelRejected` body (validation result and, for OEF, the report).
 */
export async function importOef(file: Blob): Promise<ImportOefModelResult> {
  const response = await request('/api/models/import/oef', {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml' },
    body: file,
    ownSessionHandling: true,
  });
  const body = await json(response);
  const result = body as Partial<ImportOefModelResult> | null;
  if (!result || !isModelSummary(result.model) || !result.report || !result.validation) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected import result.');
  }
  return result as ImportOefModelResult;
}

/**
 * POST /api/models: a JGF file, such as one saved by Export. Throws ApiRequestError on failure; a
 * 422 carries the `ModelRejected` body.
 */
export async function importJgf(file: Blob): Promise<SaveModelResult> {
  const response = await request('/api/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: file,
    ownSessionHandling: true,
  });
  const body = await json(response);
  const result = body as Partial<SaveModelResult> | null;
  if (!result || !isModelSummary(result.model) || !result.validation) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected import result.');
  }
  return result as SaveModelResult;
}

export function isModelRejected(value: unknown): value is ModelRejected {
  if (!isApiError(value)) return false;
  const validation: unknown = (value as { validation?: unknown }).validation;
  return typeof validation === 'object' && validation !== null;
}

/** GET /api/admin/models/damaged (Admin only): ids of stored models that can't be opened. */
export async function listDamagedModels(signal?: AbortSignal): Promise<string[]> {
  const body = await json(await request('/api/admin/models/damaged', signal ? { signal } : {}));
  const models = (body as Partial<DamagedModelListResponse> | null)?.models;
  if (
    !Array.isArray(models) ||
    !models.every((m: unknown) => typeof (m as { id?: unknown } | null)?.id === 'string')
  ) {
    throw new ApiRequestError(200, 'The server sent an unexpected list of damaged models.');
  }
  return models.map((m) => m.id);
}

/** DELETE /api/models/:id. */
export async function deleteModel(id: string): Promise<void> {
  await request(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

const isText = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

function isDatabaseStatus(value: unknown): value is DatabaseStatus {
  if (!isObject(value) || !isObject(value.migrations)) return false;
  const { migrations } = value;
  return (
    typeof value.connected === 'boolean' &&
    isText(value.host) &&
    (value.port === null || typeof value.port === 'number') &&
    isText(value.database) &&
    isText(value.user) &&
    typeof value.tls === 'boolean' &&
    typeof value.tlsVerified === 'boolean' &&
    isText(value.serverVersion) &&
    (migrations.applied === null || typeof migrations.applied === 'number') &&
    typeof migrations.total === 'number'
  );
}

// The server sends a semantic version and a short hex commit (or a word for none); anything else
// isn't shown.
const aboutVersionPattern = /^[0-9A-Za-z.+-]{1,64}$/;
const aboutCommitPattern = /^(?:[0-9a-f]{7}|unknown|development)$/;

/**
 * GET /api/about (any role): the code version the server runs. A 401 ends the session as
 * any other call does.
 */
export async function getAbout(signal?: AbortSignal): Promise<AboutResponse> {
  const body = await json(await request('/api/about', signal ? { signal } : {}));
  const about = body as Partial<Record<keyof AboutResponse, unknown>> | null;
  const version = about?.version;
  const commit = about?.commit;
  if (
    typeof version !== 'string' ||
    typeof commit !== 'string' ||
    !aboutVersionPattern.test(version) ||
    !aboutCommitPattern.test(commit)
  ) {
    throw new ApiRequestError(200, 'The server sent an unexpected version.');
  }
  return { version, commit };
}

/** GET /api/admin/database (Admin): the database connection's status, never its password. */
export async function getDatabaseStatus(signal?: AbortSignal): Promise<DatabaseStatus> {
  const body = await json(await request('/api/admin/database', signal ? { signal } : {}));
  if (!isDatabaseStatus(body)) {
    throw new ApiRequestError(200, 'The server sent an unexpected database status.');
  }
  return body;
}

/** POST /api/admin/database/test (Admin): opens a connection and runs a query. */
export async function testDatabaseConnection(): Promise<DatabaseTestResult> {
  const body = await json(await request('/api/admin/database/test', { method: 'POST' }));
  const result = body as Partial<DatabaseTestResult> | null;
  if (typeof result?.ok !== 'boolean' || typeof result.message !== 'string') {
    throw new ApiRequestError(200, 'The server sent an unexpected test result.');
  }
  return { ok: result.ok, message: result.message };
}

function isLogEntry(value: unknown): value is LogEntry {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.time === 'string' &&
    isLogLevelName(value.level) &&
    typeof value.msg === 'string' &&
    isObject(value.extra)
  );
}

export interface LogsQuery {
  from: string;
  to: string;
  /** Only entries at this level or above; all when left out. */
  level?: LogLevelName;
  /** The browser's offset from UTC at the start of `from`, as Date.getTimezoneOffset gives it. */
  tzOffset: number;
  /** The offset at the end of `to`; differs from `tzOffset` across a clock change. */
  toTzOffset: number;
}

/** GET /api/admin/logs (Admin): what the server logged on the days asked for, newest first. */
export async function getLogs(query: LogsQuery, signal?: AbortSignal): Promise<LogsResponse> {
  const params = new URLSearchParams({ from: query.from, to: query.to });
  if (query.level !== undefined) params.set('level', query.level);
  params.set('tzOffset', String(query.tzOffset));
  params.set('toTzOffset', String(query.toTzOffset));
  const body = await json(
    await request(`/api/admin/logs?${params.toString()}`, signal ? { signal } : {}),
  );
  if (
    !isObject(body) ||
    typeof body.truncated !== 'boolean' ||
    !Array.isArray(body.entries) ||
    !body.entries.every(isLogEntry)
  ) {
    throw new ApiRequestError(200, 'The server sent unexpected log entries.');
  }
  return { entries: body.entries, truncated: body.truncated };
}

function elementUrl(modelId: string, elementId?: string): string {
  const base = `/api/models/${encodeURIComponent(modelId)}/elements`;
  return elementId === undefined ? base : `${base}/${encodeURIComponent(elementId)}`;
}

function isElementChangeResult(value: unknown): value is ElementChangeResult {
  if (!isObject(value) || !isObject(value.element) || !Array.isArray(value.warnings)) return false;
  const { element } = value;
  return (
    typeof element.id === 'string' &&
    typeof element.version === 'number' &&
    isObject(element.node) &&
    (element.node.metadata === undefined || isObject(element.node.metadata))
  );
}

async function elementResult(response: Response): Promise<ElementChangeResult> {
  const body = await json(response);
  if (!isElementChangeResult(body)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected element.');
  }
  return body;
}

const jsonBody = (body: unknown): RequestInit => ({
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/**
 * POST /api/models/new (Admin): a new, empty model. A 422 carries `ElementRejected` (`fields`,
 * e.g. on `name`).
 */
export async function createModel(name: string): Promise<ModelSummary> {
  const body: NewModelRequest = { name };
  const response = await request('/api/models/new', { method: 'POST', ...jsonBody(body) });
  const result = await json(response);
  const model = (result as Partial<NewModelResult> | null)?.model;
  if (!isModelSummary(model)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected model.');
  }
  return model;
}

/** GET /api/models/:id/elements/:elementId (Modelling): one element with its version. */
export async function getElement(
  modelId: string,
  elementId: string,
  signal?: AbortSignal,
): Promise<ElementChangeResult> {
  return elementResult(await request(elementUrl(modelId, elementId), signal ? { signal } : {}));
}

/** POST /api/models/:id/elements (Modelling). A 422 carries `ElementRejected`. */
export async function createElement(
  modelId: string,
  element: NewElementRequest,
): Promise<ElementChangeResult> {
  return elementResult(
    await request(elementUrl(modelId), { method: 'POST', ...jsonBody(element) }),
  );
}

/** PATCH /api/models/:id/elements/:elementId (Modelling). 409: changed by someone else. */
export async function updateElement(
  modelId: string,
  elementId: string,
  change: UpdateElementRequest,
): Promise<ElementChangeResult> {
  return elementResult(
    await request(elementUrl(modelId, elementId), { method: 'PATCH', ...jsonBody(change) }),
  );
}

/** DELETE /api/models/:id/elements/:elementId?version=N (Modelling). */
export async function deleteElement(
  modelId: string,
  elementId: string,
  version: number,
): Promise<DeletedElementResult> {
  const response = await request(`${elementUrl(modelId, elementId)}?version=${version}`, {
    method: 'DELETE',
  });
  const body = await json(response);
  const result = body as Partial<DeletedElementResult> | null;
  if (
    typeof result?.id !== 'string' ||
    typeof result.deletedRelationshipCount !== 'number' ||
    !Array.isArray(result.deletedRelationshipIds) ||
    !Array.isArray(result.unnestedElementIds) ||
    !Array.isArray(result.referencesRemovedFrom)
  ) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected answer.');
  }
  return result as DeletedElementResult;
}

const relationshipUrl = (modelId: string, relationshipId?: string): string =>
  `/api/models/${encodeURIComponent(modelId)}/relationships${
    relationshipId === undefined ? '' : `/${encodeURIComponent(relationshipId)}`
  }`;

function isRelationshipChangeResult(value: unknown): value is RelationshipChangeResult {
  if (!isObject(value) || !isObject(value.relationship)) return false;
  const { relationship } = value;
  return (
    typeof relationship.id === 'string' &&
    typeof relationship.version === 'number' &&
    isObject(relationship.edge) &&
    Array.isArray(value.warnings) &&
    Array.isArray(value.nestingChanges)
  );
}

async function relationshipResult(response: Response): Promise<RelationshipChangeResult> {
  const body = await json(response);
  if (!isRelationshipChangeResult(body)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected relationship.');
  }
  return body;
}

/** GET /api/models/:id/relationships/:relationshipId (Modelling): one with its version. */
export async function getRelationship(
  modelId: string,
  relationshipId: string,
  signal?: AbortSignal,
): Promise<RelationshipChangeResult> {
  return relationshipResult(
    await request(relationshipUrl(modelId, relationshipId), signal ? { signal } : {}),
  );
}

/** POST /api/models/:id/relationships (Modelling). A 422 carries `RelationshipRejected`. */
export async function createRelationship(
  modelId: string,
  relationship: NewRelationshipRequest,
): Promise<RelationshipChangeResult> {
  return relationshipResult(
    await request(relationshipUrl(modelId), { method: 'POST', ...jsonBody(relationship) }),
  );
}

/** PATCH /api/models/:id/relationships/:relationshipId (Modelling). 409: changed meanwhile. */
export async function updateRelationship(
  modelId: string,
  relationshipId: string,
  change: UpdateRelationshipRequest,
): Promise<RelationshipChangeResult> {
  return relationshipResult(
    await request(relationshipUrl(modelId, relationshipId), {
      method: 'PATCH',
      ...jsonBody(change),
    }),
  );
}

/** A definition of either list (element properties may also be References). */
type AnyPropertyDefinition = RelationshipPropertyDefinition | ElementPropertyDefinition;

function isDefinition(value: unknown, list: PropertyList): value is AnyPropertyDefinition {
  return (
    isObject(value) &&
    typeof value.key === 'string' &&
    typeof value.name === 'string' &&
    (value.kind === 'text' ||
      (list === 'element' && value.kind === 'reference') ||
      (value.kind === 'choice' &&
        Array.isArray(value.options) &&
        value.options.every((option) => typeof option === 'string'))) &&
    typeof value.fromModels === 'boolean' &&
    typeof value.version === 'number'
  );
}

async function propertyResult(
  response: Response,
  list: PropertyList,
): Promise<AnyPropertyDefinition> {
  const body = await json(response);
  const property = isObject(body) ? body.property : undefined;
  if (!isDefinition(property, list)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected property.');
  }
  return property;
}

/** A change's address: the list (`for=element` for element properties) and the key. */
const propertyUrl = (list: PropertyList, key?: string): string => {
  const query = [
    ...(list === 'element' ? ['for=element'] : []),
    ...(key === undefined ? [] : [`key=${encodeURIComponent(key)}`]),
  ];
  return `/api/properties${query.length === 0 ? '' : `?${query.join('&')}`}`;
};

/** Both lists of defined properties, each by name. */
export interface DefinedPropertyLists {
  relationship: RelationshipPropertyDefinition[];
  element: ElementPropertyDefinition[];
}

/** GET /api/properties (everyone with a role): the properties defined for relationships and elements. */
export async function listProperties(signal?: AbortSignal): Promise<DefinedPropertyLists> {
  const body = await json(await request('/api/properties', signal ? { signal } : {}));
  const properties = isObject(body) ? body.properties : undefined;
  // An older server sends no element list: none are defined there.
  const elements = isObject(body) ? (body.elementProperties ?? []) : undefined;
  if (
    !Array.isArray(properties) ||
    !properties.every((each) => isDefinition(each, 'relationship')) ||
    !Array.isArray(elements) ||
    !elements.every((each) => isDefinition(each, 'element'))
  ) {
    throw new ApiRequestError(200, 'The server sent an unexpected list of properties.');
  }
  return {
    relationship: properties as RelationshipPropertyDefinition[],
    element: elements,
  };
}

/** How the keys of both lists are used in the models. */
export interface DefinedPropertyUsage {
  relationship: RelationshipPropertyUsage[];
  element: ElementPropertyUsage[];
}

/** GET /api/properties/usage (Admin): how each property's key is used in the models. */
export async function propertyUsage(signal?: AbortSignal): Promise<DefinedPropertyUsage> {
  const body = await json(await request('/api/properties/usage', signal ? { signal } : {}));
  const usage = isObject(body) ? body.usage : undefined;
  const elements = isObject(body) ? (body.elementUsage ?? []) : undefined;
  if (!Array.isArray(usage) || !Array.isArray(elements)) {
    throw new ApiRequestError(200, 'The server sent an unexpected answer.');
  }
  return {
    relationship: usage as RelationshipPropertyUsage[],
    element: elements as ElementPropertyUsage[],
  };
}

/** POST /api/properties (Admin), to the list named. A 422 carries `fields`. */
export async function createProperty(
  property: NewRelationshipPropertyRequest | NewElementPropertyRequest,
  list: PropertyList = 'relationship',
): Promise<AnyPropertyDefinition> {
  return propertyResult(
    await request(propertyUrl(list), { method: 'POST', ...jsonBody(property) }),
    list,
  );
}

/** PATCH /api/properties?key=… (Admin). 409: changed meanwhile; 404: deleted. */
export async function updateProperty(
  key: string,
  change: UpdateRelationshipPropertyRequest | UpdateElementPropertyRequest,
  list: PropertyList = 'relationship',
): Promise<AnyPropertyDefinition> {
  return propertyResult(
    await request(propertyUrl(list, key), { method: 'PATCH', ...jsonBody(change) }),
    list,
  );
}

/** DELETE /api/properties?key=… (Admin): the property and its values in every model. */
export async function deleteProperty(
  key: string,
  list: PropertyList = 'relationship',
): Promise<DeletedRelationshipPropertyResult> {
  const response = await request(propertyUrl(list, key), { method: 'DELETE' });
  const body = await json(response);
  const result = body as Partial<DeletedRelationshipPropertyResult> | null;
  if (typeof result?.values !== 'number' || typeof result.models !== 'number') {
    throw new ApiRequestError(response.status, 'The server sent an unexpected answer.');
  }
  return result as DeletedRelationshipPropertyResult;
}

/** DELETE /api/models/:id/relationships/:relationshipId?version=N (Modelling). */
export async function deleteRelationship(
  modelId: string,
  relationshipId: string,
  version: number,
): Promise<DeletedRelationshipResult> {
  const response = await request(`${relationshipUrl(modelId, relationshipId)}?version=${version}`, {
    method: 'DELETE',
  });
  const body = await json(response);
  const result = body as Partial<DeletedRelationshipResult> | null;
  if (typeof result?.id !== 'string' || !Array.isArray(result.nestingChanges)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected answer.');
  }
  return result as DeletedRelationshipResult;
}

const viewUrl = (modelId: string, viewId?: string): string =>
  `/api/models/${encodeURIComponent(modelId)}/views${
    viewId === undefined ? '' : `/${encodeURIComponent(viewId)}`
  }`;

function isViewSummary(value: unknown): value is ViewSummary {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    (value.folder === undefined || value.folder === null || typeof value.folder === 'string') &&
    typeof value.version === 'number' &&
    typeof value.elementCount === 'number' &&
    typeof value.relationshipCount === 'number'
  );
}

/** A summary with its folder: none when the server sent none. */
function withFolder<View extends ViewSummary>(view: View): View {
  return typeof view.folder === 'string' ? view : { ...view, folder: null };
}

const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string');

function isCardLayout(value: unknown): value is ViewCardLayout {
  return (
    isObject(value) &&
    typeof value.elementId === 'string' &&
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y) &&
    (value.width === undefined || (typeof value.width === 'number' && Number.isFinite(value.width)))
  );
}

const isPoint = (value: unknown): boolean =>
  isObject(value) &&
  typeof value.x === 'number' &&
  Number.isFinite(value.x) &&
  typeof value.y === 'number' &&
  Number.isFinite(value.y);

function isLineRoute(value: unknown): value is ViewLineRoute {
  return (
    isObject(value) &&
    typeof value.relationshipId === 'string' &&
    Array.isArray(value.points) &&
    value.points.every(isPoint)
  );
}

function isStoredView(value: unknown): value is StoredView {
  if (!isViewSummary(value)) return false;
  const fields = value as unknown as Record<string, unknown>;
  return (
    isIdList(fields.elementIds) &&
    isIdList(fields.relationshipIds) &&
    Array.isArray(fields.layout) &&
    fields.layout.every(isCardLayout) &&
    Array.isArray(fields.routes) &&
    fields.routes.every(isLineRoute)
  );
}

async function viewResult(response: Response): Promise<StoredView> {
  const body = await json(response);
  const view = isObject(body) ? body.view : undefined;
  if (!isStoredView(view)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected view.');
  }
  return withFolder(view);
}

/** GET /api/models/:id/views (Viewer or Modeller): the model's views, by name. */
export async function listViews(modelId: string, signal?: AbortSignal): Promise<ViewSummary[]> {
  const body = await json(await request(viewUrl(modelId), signal ? { signal } : {}));
  const views = isObject(body) ? body.views : undefined;
  if (!Array.isArray(views) || !views.every(isViewSummary)) {
    throw new ApiRequestError(200, 'The server sent an unexpected list of views.');
  }
  return views.map(withFolder);
}

/** GET /api/models/:id/elements/:elementId/views (Viewer or Modeller): the views holding the element. */
export async function listElementViews(
  modelId: string,
  elementId: string,
  signal?: AbortSignal,
): Promise<ViewSummary[]> {
  const url = `${elementUrl(modelId, elementId)}/views`;
  const body = await json(await request(url, signal ? { signal } : {}));
  const views = isObject(body) ? body.views : undefined;
  if (!Array.isArray(views) || !views.every(isViewSummary)) {
    throw new ApiRequestError(200, 'The server sent an unexpected list of views.');
  }
  return views.map(withFolder);
}

/** GET /api/models/:id/views/:viewId (Viewer or Modeller): a view with its element and relationship ids. */
export async function getView(
  modelId: string,
  viewId: string,
  signal?: AbortSignal,
): Promise<StoredView> {
  return viewResult(await request(viewUrl(modelId, viewId), signal ? { signal } : {}));
}

/** POST /api/models/:id/views (Modeller). A 422 carries `ViewRejected` (`fields`). */
export async function createView(modelId: string, view: NewViewRequest): Promise<StoredView> {
  return viewResult(await request(viewUrl(modelId), { method: 'POST', ...jsonBody(view) }));
}

/** PATCH /api/models/:id/views/:viewId (Modeller): a new name. 409: changed meanwhile. */
export async function renameView(
  modelId: string,
  viewId: string,
  change: RenameViewRequest,
): Promise<ViewSummary> {
  const response = await request(viewUrl(modelId, viewId), {
    method: 'PATCH',
    ...jsonBody(change),
  });
  return summaryResult(response);
}

async function summaryResult(response: Response): Promise<ViewSummary> {
  const body = await json(response);
  const view = isObject(body) ? body.view : undefined;
  if (!isViewSummary(view)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected view.');
  }
  return withFolder(view);
}

/**
 * PUT /api/models/:id/views/:viewId/folder (Modeller): puts the view in a folder, or (null) takes
 * it out. Not version-checked. 422 on `folder`: a new folder whose name exists, or a bad name.
 */
export async function moveView(
  modelId: string,
  viewId: string,
  move: MoveViewRequest,
): Promise<ViewSummary> {
  return summaryResult(
    await request(`${viewUrl(modelId, viewId)}/folder`, { method: 'PUT', ...jsonBody(move) }),
  );
}

/**
 * PATCH /api/models/:id/view-folders (Modeller): renames a folder on all its views. 404: no view
 * is in it any more; 422 on `folder`: another folder has the name.
 */
export async function renameViewFolder(
  modelId: string,
  rename: RenameViewFolderRequest,
): Promise<RenamedViewFolderResult> {
  const response = await request(`/api/models/${encodeURIComponent(modelId)}/view-folders`, {
    method: 'PATCH',
    ...jsonBody(rename),
  });
  const body = await json(response);
  const folder = isObject(body) ? body.folder : undefined;
  const views = isObject(body) ? body.views : undefined;
  if (typeof folder !== 'string' || !Array.isArray(views) || !views.every(isViewSummary)) {
    throw new ApiRequestError(response.status, 'The server sent an unexpected answer.');
  }
  return { folder, views: views.map(withFolder) };
}

/** PUT /api/models/:id/views/:viewId/contents (Modeller): new contents. 409: changed meanwhile. */
export async function replaceViewContents(
  modelId: string,
  viewId: string,
  contents: ReplaceViewContentsRequest,
): Promise<StoredView> {
  return viewResult(
    await request(`${viewUrl(modelId, viewId)}/contents`, {
      method: 'PUT',
      ...jsonBody(contents),
    }),
  );
}

/**
 * PUT /api/models/:id/views/:viewId/layout (Modeller): where the view's cards are. 409: changed
 * meanwhile.
 */
export async function replaceViewLayout(
  modelId: string,
  viewId: string,
  layout: ReplaceViewLayoutRequest,
): Promise<StoredView> {
  return viewResult(
    await request(`${viewUrl(modelId, viewId)}/layout`, {
      method: 'PUT',
      ...jsonBody(layout),
    }),
  );
}

/** DELETE /api/models/:id/views/:viewId?version=N (Modeller). */
export async function deleteView(modelId: string, viewId: string, version: number): Promise<void> {
  await request(`${viewUrl(modelId, viewId)}?version=${version}`, { method: 'DELETE' });
}

/** A string or null; missing (a server from before the field) reads as null. */
const isOptionalText = (value: unknown): boolean =>
  value === undefined || value === null || typeof value === 'string';

function isBranding(value: unknown): value is Branding {
  if (!isObject(value)) return false;
  const colour = (c: unknown) => c === null || isHexColour(c);
  return (
    colour(value.primary) &&
    colour(value.secondary) &&
    (value.logoUrl === null || typeof value.logoUrl === 'string') &&
    isOptionalText(value.title) &&
    isOptionalText(value.darkLogoUrl) &&
    isOptionalText(value.iconUrl) &&
    typeof value.version === 'number' &&
    Number.isInteger(value.version) &&
    value.version >= 0
  );
}

async function brandingResult(response: Response): Promise<Branding> {
  const body = await json(response);
  if (!isBranding(body)) {
    throw new ApiRequestError(response.status, 'The server sent unexpected branding.');
  }
  return {
    // A title that breaks the rules is never shown: the default instead.
    title: validProductTitle(body.title),
    primary: body.primary,
    secondary: body.secondary,
    logoUrl: body.logoUrl,
    darkLogoUrl: body.darkLogoUrl ?? null,
    iconUrl: body.iconUrl ?? null,
    version: body.version,
  };
}

/**
 * GET /api/branding (public): the title, colours, image URLs and the version; neutral = all null.
 */
export async function getBranding(signal?: AbortSignal): Promise<Branding> {
  return brandingResult(
    await request('/api/branding', { ...(signal ? { signal } : {}), ownSessionHandling: true }),
  );
}

/** PUT /api/admin/branding (Admin): both colours (null removes one). 409: changed meanwhile. */
export async function saveBrandingColours(
  primary: string | null,
  secondary: string | null,
  version: number,
): Promise<Branding> {
  return brandingResult(
    await request('/api/admin/branding', {
      method: 'PUT',
      ...jsonBody({ primary, secondary, version }),
    }),
  );
}

/** PUT /api/admin/branding/title (Admin): the product title, or null for the default. */
export async function saveBrandingTitle(title: string | null, version: number): Promise<Branding> {
  return brandingResult(
    await request('/api/admin/branding/title', {
      method: 'PUT',
      ...jsonBody({ title, version }),
    }),
  );
}

/** The branding images, by their path under /api/admin/branding/. */
export type BrandingImage = 'logo' | 'dark-logo' | 'icon';

/** PUT /api/admin/branding/<image>?version=N (Admin): the image file as the raw body. */
export async function uploadBrandingImage(
  image: BrandingImage,
  file: Blob,
  type: LogoMediaType,
  version: number,
): Promise<Branding> {
  return brandingResult(
    await request(`/api/admin/branding/${image}?version=${version}`, {
      method: 'PUT',
      headers: { 'Content-Type': type },
      body: file,
    }),
  );
}

/** DELETE /api/admin/branding/<image>?version=N (Admin). */
export async function removeBrandingImage(
  image: BrandingImage,
  version: number,
): Promise<Branding> {
  return brandingResult(
    await request(`/api/admin/branding/${image}?version=${version}`, { method: 'DELETE' }),
  );
}

/** PUT /api/admin/branding/logo?version=N (Admin): the image file as the raw body. */
export async function uploadBrandingLogo(
  file: Blob,
  type: LogoMediaType,
  version: number,
): Promise<Branding> {
  return uploadBrandingImage('logo', file, type, version);
}

/** DELETE /api/admin/branding/logo?version=N (Admin). */
export async function removeBrandingLogo(version: number): Promise<Branding> {
  return removeBrandingImage('logo', version);
}

/**
 * DELETE /api/admin/branding?version=N (Admin): no title, colours, logos or icon, for everyone.
 */
export async function resetBranding(version: number): Promise<Branding> {
  return brandingResult(
    await request(`/api/admin/branding?version=${version}`, { method: 'DELETE' }),
  );
}

// ---- AI agents: the consent page and Connected apps -------------------------------------------

const isString = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null => value === null || isString(value);

function isConnectedApp(value: unknown): value is ConnectedApp {
  if (!isObject(value)) return false;
  return (
    isString(value.id) &&
    isTextOrNull(value.clientName) &&
    isString(value.redirectHost) &&
    typeof value.loopback === 'boolean' &&
    isString(value.connectedAt) &&
    isTextOrNull(value.lastUsedAt) &&
    isTextOrNull(value.rolesCheckedAt) &&
    isTextOrNull(value.idleEndsAt) &&
    isTextOrNull(value.expiresAt) &&
    // One end or the other: a fixed end (an older connection) or an idle end.
    (value.expiresAt !== null || value.idleEndsAt !== null)
  );
}

/** GET /api/agents/requests/:id: the agent asking to connect, for the consent page. */
export async function getAgentRequest(id: string, signal?: AbortSignal): Promise<AgentRequest> {
  const body = await json(
    await request(`/api/agents/requests/${encodeURIComponent(id)}`, signal ? { signal } : {}),
  );
  if (
    !isObject(body) ||
    !isTextOrNull(body.clientName) ||
    !isString(body.redirectHost) ||
    typeof body.loopback !== 'boolean'
  ) {
    throw new ApiRequestError(200, 'The server sent an unexpected request.');
  }
  return body as unknown as AgentRequest;
}

/** POST /api/agents/requests/:id: the user's decision. Where the browser goes next. */
export async function decideAgentRequest(id: string, allow: boolean): Promise<string> {
  const body = await json(
    await request(`/api/agents/requests/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allow } satisfies AgentDecision),
    }),
  );
  const location = (body as Partial<AgentDecisionResult> | null)?.location;
  // Only ever an absolute https or http address, from the server.
  if (!isString(location) || !/^https?:\/\//.test(location)) {
    throw new ApiRequestError(200, 'The server sent an unexpected answer.');
  }
  return location;
}

/** GET /api/agents: the user's own connections, newest first. */
export async function listConnectedApps(signal?: AbortSignal): Promise<ConnectedApp[]> {
  const body = await json(await request('/api/agents', signal ? { signal } : {}));
  const apps = (body as Partial<ConnectedAppList> | null)?.apps;
  if (!Array.isArray(apps) || !apps.every(isConnectedApp)) {
    throw new ApiRequestError(200, 'The server sent an unexpected list.');
  }
  return apps;
}

/** DELETE /api/agents/:id. Already gone (404) counts as done. */
export async function disconnectApp(id: string): Promise<void> {
  try {
    await request(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return;
    throw error;
  }
}

/** GET /api/admin/agents: every user's connections (Admin). */
export async function listAllConnectedApps(signal?: AbortSignal): Promise<AdminConnectedApp[]> {
  const body = await json(await request('/api/admin/agents', signal ? { signal } : {}));
  const apps = (body as Partial<AdminConnectedAppList> | null)?.apps;
  if (
    !Array.isArray(apps) ||
    !apps.every((app) => isConnectedApp(app) && isString(app.userId) && isString(app.userName))
  ) {
    throw new ApiRequestError(200, 'The server sent an unexpected list.');
  }
  return apps;
}

/** DELETE /api/admin/agents/:id (Admin). Already gone (404) counts as done. */
export async function adminDisconnectApp(id: string): Promise<void> {
  try {
    await request(`/api/admin/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return;
    throw error;
  }
}

async function disconnected(response: Response): Promise<number> {
  const count = ((await json(response)) as Partial<AdminDisconnectResult> | null)?.disconnected;
  if (typeof count !== 'number')
    throw new ApiRequestError(200, 'The server sent an unexpected answer.');
  return count;
}

/** DELETE /api/admin/agents/users/:userId (Admin): how many ended. */
export async function adminDisconnectUser(userId: string): Promise<number> {
  return disconnected(
    await request(`/api/admin/agents/users/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
  );
}

/** DELETE /api/admin/agents (Admin): how many ended. */
export async function adminDisconnectAll(): Promise<number> {
  return disconnected(await request('/api/admin/agents', { method: 'DELETE' }));
}

const agentStates: readonly unknown[] = ['enabled', 'disabled', 'deleted'];
const agentRoles: readonly unknown[] = ['Modeller', 'Viewer'];

function isAutonomousAgent(value: unknown): value is AutonomousAgent {
  if (!isObject(value)) return false;
  return (
    isString(value.id) &&
    isString(value.displayName) &&
    isString(value.objectId) &&
    isString(value.appId) &&
    Array.isArray(value.roles) &&
    value.roles.every((role) => agentRoles.includes(role)) &&
    agentStates.includes(value.state) &&
    isString(value.firstUsedAt) &&
    isString(value.lastUsedAt) &&
    isString(value.checkedAt) &&
    isTextOrNull(value.blockedAt) &&
    isTextOrNull(value.blockedByName)
  );
}

/** GET /api/admin/autonomous-agents (Admin): the agents that call without a person signing in. */
export async function listAutonomousAgents(signal?: AbortSignal): Promise<AutonomousAgentList> {
  const body = await json(await request('/api/admin/autonomous-agents', signal ? { signal } : {}));
  const list = body as Partial<AutonomousAgentList> | null;
  if (
    typeof list?.enabled !== 'boolean' ||
    !Array.isArray(list.agents) ||
    !list.agents.every(isAutonomousAgent)
  ) {
    throw new ApiRequestError(200, 'The server sent an unexpected list.');
  }
  return { enabled: list.enabled, agents: list.agents };
}

/** POST /api/admin/autonomous-agents/:id (Admin): blocks or unblocks it; the agent as it is now. */
export async function setAutonomousAgentBlocked(
  id: string,
  blocked: boolean,
): Promise<AutonomousAgent> {
  const body = await json(
    await request(`/api/admin/autonomous-agents/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocked } satisfies AutonomousAgentBlock),
    }),
  );
  if (!isAutonomousAgent(body)) {
    throw new ApiRequestError(200, 'The server sent an unexpected answer.');
  }
  return body;
}

/** GET /api/sign-in-method (public): which sign-in the signed-out page shows. */
export async function getSignInMethod(signal?: AbortSignal): Promise<SignInMethodResponse> {
  const body = await json(await request('/api/sign-in-method', signal ? { signal } : {}));
  const { method, firstSignIn } = (body ?? {}) as Partial<SignInMethodResponse>;
  if (method !== 'oidc' && method !== 'local') {
    throw new ApiRequestError(200, 'The server sent an unexpected answer.');
  }
  return { method, firstSignIn: firstSignIn === true };
}

/**
 * POST /auth/local/login: signs in with an email address and password. A 401 is a refused sign-in, not
 * an ended session. Throws ApiRequestError with the server's message.
 */
export async function signInLocally(signIn: LocalSignInRequest): Promise<LocalSignInResult> {
  const body = await json(
    await request('/auth/local/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signIn),
      ownSessionHandling: true,
    }),
  );
  const answer = body as { result?: unknown; profileRequired?: unknown } | null;
  if (answer?.result === 'signed-in') return { result: 'signed-in' };
  if (answer?.result === 'password-change-required') {
    return { result: 'password-change-required', profileRequired: answer.profileRequired === true };
  }
  throw new ApiRequestError(200, 'The server sent an unexpected answer.');
}

/** POST /api/me/password: a signed-in local user changes their own password. */
export async function changeOwnPassword(change: ChangePasswordRequest): Promise<void> {
  await request('/api/me/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
  });
}

function isSsoProviderSettings(value: unknown): value is SsoProviderSettings {
  if (!isObject(value) || !isObject(value.roleValues)) return false;
  const { roleValues } = value;
  return (
    isString(value.issuer) &&
    isString(value.clientId) &&
    isString(value.rolesClaim) &&
    roles.every((role) => isString(roleValues[role]))
  );
}

function isSsoUsableTest(value: unknown): value is SsoUsableTest {
  return (
    isObject(value) &&
    isString(value.id) &&
    isString(value.expiresAt) &&
    typeof value.signsOut === 'boolean'
  );
}

function isSsoSettings(value: unknown): value is SsoSettings {
  return (
    isObject(value) &&
    typeof value.enabled === 'boolean' &&
    (value.managedBy === 'app' || value.managedBy === 'host') &&
    typeof value.recovery === 'boolean' &&
    typeof value.hasClientSecret === 'boolean' &&
    isString(value.redirectUri) &&
    (value.settings === null || isSsoProviderSettings(value.settings)) &&
    (value.draft === null || isSsoProviderSettings(value.draft)) &&
    (value.test === null || isSsoUsableTest(value.test))
  );
}

/** GET /api/sso (Admin): whether SSO is on, and its settings without the client secret. */
export async function getSsoSettings(signal?: AbortSignal): Promise<SsoSettings> {
  const body = await json(await request('/api/sso', signal ? { signal } : {}));
  if (!isSsoSettings(body)) {
    throw new ApiRequestError(200, 'The server sent unexpected SSO settings.');
  }
  return body;
}

/** POST /api/sso/test (Admin): the provider's address for the test sign-in. */
export async function startSsoTest(test: SsoTestRequest): Promise<string> {
  const body = await json(
    await request('/api/sso/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(test),
    }),
  );
  const location = (body as Partial<SsoTestResult> | null)?.location;
  if (!isString(location) || !/^https?:\/\//.test(location)) {
    throw new ApiRequestError(200, 'The server sent no address for the test sign-in.');
  }
  return location;
}

/** POST /api/sso/on (Admin): puts tested settings in use. Says whether everyone was signed out. */
export async function turnSsoOn(on: SsoOnRequest): Promise<boolean> {
  const body = await json(
    await request('/api/sso/on', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(on),
    }),
  );
  const signedOut = (body as Partial<SsoOnResult> | null)?.signedOut;
  if (typeof signedOut !== 'boolean') {
    throw new ApiRequestError(200, 'The server sent an unexpected answer.');
  }
  return signedOut;
}

/** POST /api/sso/off (Admin), with a local Admin's sign-in: signs them in and everyone else out. */
export async function turnSsoOff(off: SsoOffRequest): Promise<void> {
  await request('/api/sso/off', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(off),
  });
}

function isLocalUser(value: unknown): value is LocalUser {
  return (
    isObject(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isTextOrNull(value.email) &&
    isString(value.signInName) &&
    Array.isArray(value.roles) &&
    value.roles.every(isRole) &&
    typeof value.disabled === 'boolean' &&
    typeof value.mustChangePassword === 'boolean' &&
    isTextOrNull(value.lockedUntil) &&
    isString(value.createdAt)
  );
}

function localUserIn(body: unknown): LocalUser {
  const user = (body as Partial<LocalUserResult> | null)?.user;
  if (!isLocalUser(user)) throw new ApiRequestError(200, 'The server sent an unexpected user.');
  return user;
}

function firstPasswordIn(body: unknown): string {
  const password = (body as Partial<FirstPasswordResult> | null)?.password;
  if (!isString(password) || password === '') {
    throw new ApiRequestError(200, 'The server sent no first password.');
  }
  return password;
}

/** GET /api/users (Admin): the local users, by full name. */
export async function listLocalUsers(signal?: AbortSignal): Promise<LocalUser[]> {
  const body = await json(await request('/api/users', signal ? { signal } : {}));
  const users = (body as Partial<LocalUserList> | null)?.users;
  if (!Array.isArray(users) || !users.every(isLocalUser)) {
    throw new ApiRequestError(200, 'The server sent an unexpected list.');
  }
  return users;
}

/** POST /api/users (Admin): the new user, and the first password the server made, this once. */
export async function createLocalUser(user: NewLocalUserRequest): Promise<NewLocalUserResult> {
  const body = await json(
    await request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(user),
    }),
  );
  return { user: localUserIn(body), password: firstPasswordIn(body) };
}

/** PATCH /api/users/:id (Admin). */
export async function updateLocalUser(
  id: string,
  change: UpdateLocalUserRequest,
): Promise<LocalUser> {
  return localUserIn(
    await json(
      await request(`/api/users/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      }),
    ),
  );
}

/** POST /api/users/:id/password (Admin): a new first password, made by the server. */
export async function resetLocalUserPassword(id: string): Promise<string> {
  return firstPasswordIn(
    await json(await request(`/api/users/${encodeURIComponent(id)}/password`, { method: 'POST' })),
  );
}

/** DELETE /api/users/:id (Admin). Already gone (404) counts as done. */
export async function removeLocalUser(id: string): Promise<void> {
  try {
    await request(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return;
    throw error;
  }
}
