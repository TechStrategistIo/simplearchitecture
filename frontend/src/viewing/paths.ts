import {
  catalogTabs,
  maxGroupByKeyLength,
  type CatalogTab,
  type Space,
} from '@simplearchitecture/shared';

/**
 * URLs of the explorer, in Viewing (read-only) and Modelling (editing). Both spaces use the same
 * sub-paths, so a deep link works in either by swapping the first segment. Ids are URL-encoded:
 * OEF identifiers can hold any character.
 */

export type ExplorerSpace = 'viewing' | 'modelling';

/** Where a link on an Admin page opens a model: Viewing, else Modelling, else nowhere (null). */
export function openSpace(allowed: readonly Space[]): ExplorerSpace | null {
  if (allowed.includes('viewing')) return 'viewing';
  return allowed.includes('modelling') ? 'modelling' : null;
}

export const viewingHome = '/viewing';
export const modellingHome = '/modelling';

export function spaceHome(space: ExplorerSpace): string {
  return space === 'modelling' ? modellingHome : viewingHome;
}

export function modelPath(modelId: string, space: ExplorerSpace = 'viewing'): string {
  return `${spaceHome(space)}/models/${encodeURIComponent(modelId)}`;
}

/** An element's address, with the depth, the relationship properties shown and the Group by. */
export function elementPath(
  modelId: string,
  elementId: string,
  depth?: number,
  space: ExplorerSpace = 'viewing',
  shown: readonly string[] = [],
  group?: string,
): string {
  const path = `${modelPath(modelId, space)}/elements/${encodeURIComponent(elementId)}`;
  const query = [
    ...(depth === undefined ? [] : [`depth=${depth}`]),
    ...shown.map((key) => `show=${encodeURIComponent(key)}`),
    ...(group === undefined ? [] : [`group=${encodeURIComponent(group)}`]),
  ].join('&');
  return query === '' ? path : `${path}?${query}`;
}

/**
 * A view's address: `…/models/<model>/views/<view>`, with the relationship properties shown
 * (`?show=`). Depth and Canvas | Catalog don't apply to a view.
 */
export function viewPath(
  modelId: string,
  viewId: string,
  space: ExplorerSpace = 'viewing',
  shown: readonly string[] = [],
): string {
  const path = `${modelPath(modelId, space)}/views/${encodeURIComponent(viewId)}`;
  const query = shown.map((key) => `show=${encodeURIComponent(key)}`).join('&');
  return query === '' ? path : `${path}?${query}`;
}

/** The model's start page, keeping only the relationship properties shown (Close view). */
export function modelStartPath(
  modelId: string,
  space: ExplorerSpace,
  shown: readonly string[] = [],
): string {
  const query = shown.map((key) => `show=${encodeURIComponent(key)}`).join('&');
  const path = modelPath(modelId, space);
  return query === '' ? path : `${path}?${query}`;
}

/**
 * The parameters a view's address doesn't use: depth, Canvas | Catalog with its tab, and Group by
 * (a view keeps its own).
 */
const notForViews = ['depth', 'view', 'type', 'tab', 'group'] as const;

/**
 * A view's address search without what doesn't apply to a view, or undefined when it has none of
 * it. "?" unless empty.
 */
export function viewSearchCleaned(params: URLSearchParams): string | undefined {
  if (!notForViews.some((key) => params.has(key))) return undefined;
  const next = new URLSearchParams(params);
  for (const key of notForViews) next.delete(key);
  const text = next.toString();
  return text === '' ? '' : `?${text}`;
}

/** Most properties a viewpoint can select, and the longest name read from an address. */
export const maxShownProperties = 20;
export const maxShownKeyLength = 100;

/**
 * The relationship properties a viewpoint shows, from the address (`show=protocol&show=auth`). Only
 * the address holds them, so a viewpoint can be shared as a link: a property name is model content,
 * so it never goes in the browser's storage.
 */
export function readShownProperties(params: URLSearchParams): string[] {
  const keys = params.getAll('show').filter((key) => key !== '' && key.length <= maxShownKeyLength);
  return [...new Set(keys)].slice(0, maxShownProperties);
}

/** The address's search with these properties shown; other parameters stay. "?" unless empty. */
export function shownPropertiesSearch(params: URLSearchParams, keys: readonly string[]): string {
  const next = new URLSearchParams(params);
  next.delete('show');
  for (const key of keys) next.append('show', key);
  const text = next.toString();
  return text === '' ? '' : `?${text}`;
}

export { maxGroupByKeyLength };

/**
 * The property the canvas is grouped by, from the address (`group=owningTeam`, `group=type`), or
 * undefined. Outside a view only the address holds it, so a grouping can be shared as a link; a
 * property name is model content, so it never goes in the browser's storage.
 */
export function readGroupBy(params: URLSearchParams): string | undefined {
  const key = params.get('group');
  return key === null || key === '' || key.length > maxGroupByKeyLength ? undefined : key;
}

/** The address's search with this Group by (none: undefined); other parameters stay. */
export function groupBySearch(params: URLSearchParams, key: string | undefined): string {
  const next = new URLSearchParams(params);
  if (key === undefined) next.delete('group');
  else next.set('group', key);
  const text = next.toString();
  return text === '' ? '' : `?${text}`;
}

/**
 * The explorer's middle view, in the address next to `depth`:
 * nothing for the canvas, `view=catalog` for the catalog, with `type=Application` for its tab
 * (none for All). An older `tab=` is still read. The sort is kept per model and tab instead.
 */
export type ExplorerView = 'canvas' | 'catalog';

const viewKeys = ['view', 'type', 'tab'] as const;

/** The view and the catalog's tab read from the address. Anything unknown reads as its default. */
export function readExplorerView(params: URLSearchParams): {
  view: ExplorerView;
  tab: CatalogTab;
} {
  const view: ExplorerView = params.get('view') === 'catalog' ? 'catalog' : 'canvas';
  const asked = (params.get('type') ?? params.get('tab'))?.toLowerCase();
  const tab = catalogTabs.find((t) => t.toLowerCase() === asked) ?? 'all';
  return { view, tab };
}

/**
 * The address's search with the view (and for the catalog its tab) set; other parameters, such as
 * `depth`, stay. All is left out. Starts with "?" unless empty.
 */
export function explorerSearch(
  params: URLSearchParams,
  view: ExplorerView,
  tab: CatalogTab = 'all',
): string {
  const next = new URLSearchParams(params);
  for (const key of viewKeys) next.delete(key);
  if (view === 'catalog') {
    next.set('view', 'catalog');
    if (tab !== 'all') next.set('type', tab);
  }
  const text = next.toString();
  return text === '' ? '' : `?${text}`;
}
