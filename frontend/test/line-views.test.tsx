import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildModelGraph,
  relationshipViewFields,
  type JgfDocument,
  type JgfEdge,
} from '@simplearchitecture/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as Labels from '../src/viewing/explorer/canvas/labels';
import {
  isGrayed,
  linkText,
  mergeRelationships,
  type CanvasLink,
} from '../src/viewing/explorer/canvas/view';
import { readShownProperties, shownPropertiesSearch } from '../src/viewing/paths';
import { bakeryId, bakeryModel, bakerySummary } from './fixtures';
import {
  currentLocation,
  modellerAndViewer,
  renderAt,
  stubApi,
  viewer,
  type Handler,
} from './helpers';

// Viewpoints by relationship metadata. Made-up data (the bakery fixture).

// jsdom has no layout, so no spot is ever free for a label: place every label at the origin.
vi.mock('../src/viewing/explorer/canvas/labels', async (importOriginal) => ({
  ...(await importOriginal<typeof Labels>()),
  placeLabel: () => ({ x: 0, y: 0 }),
}));

const withMetadata = (edge: JgfEdge): JgfEdge => {
  if (edge.source === 'customer') {
    return { ...edge, metadata: { ...edge.metadata, protocol: 'REST', auth: 'OAuth' } };
  }
  if (edge.source === 'till') {
    return { ...edge, metadata: { ...edge.metadata, owner: 'Made-up team' } };
  }
  return edge;
};
const model: JgfDocument = {
  graph: { ...bakeryModel.graph, edges: (bakeryModel.graph.edges ?? []).map(withMetadata) },
};

function api(document: JgfDocument = model): Handler {
  return ({ url, method }) => {
    if (method !== 'GET') return undefined;
    if (url === '/api/models') return Response.json({ models: [bakerySummary] });
    if (url === `/api/models/${bakeryId}`) return Response.json(document);
    return undefined;
  };
}

const at = (show = '') => `/viewing/models/${bakeryId}/elements/shop?depth=1${show}`;
const canvas = () => screen.getByRole('region', { name: /^Diagram:/ });
const cardCount = (count: number) =>
  waitFor(() => {
    expect(canvas().querySelectorAll('.card')).toHaveLength(count);
  });
const line = (name: string) =>
  [...canvas().querySelectorAll('.react-flow__edge')].find(
    (edge) => edge.getAttribute('aria-label') === name,
  ) as HTMLElement;
const customerLine = () => line('Customer relates to Web Shop');
const tillLine = () => line('Till relates to Web Shop');
const labels = () =>
  [...document.querySelectorAll('.edge-label')].map((label) => label.textContent).sort();
/** Show Viewpoints: always open, so its choices are always there. */
const viewpoints = () => screen.getByRole('group', { name: 'Show Viewpoints' });
/** The names of the choices ticked. */
const ticked = () =>
  within(viewpoints())
    .getAllByRole<HTMLInputElement>('checkbox')
    .filter((box) => box.checked)
    .map((box) => box.closest('label')?.textContent);
const pick = (name: string) => {
  fireEvent.click(within(viewpoints()).getByRole('checkbox', { name }));
};

async function open(show = '', document: JgfDocument = model) {
  stubApi(viewer, api(document));
  renderAt(at(show));
  await cardCount(6);
}

beforeEach(() => {
  localStorage.clear();
});

describe('which properties a viewpoint can show', () => {
  it('lists custom properties and Architecture state by name, without technical keys', () => {
    const graph = buildModelGraph({
      graph: {
        ...model.graph,
        edges: [
          ...(model.graph.edges ?? []),
          {
            id: 'x1',
            source: 'shop',
            target: 'till',
            relation: 'Relation',
            metadata: {
              description: 'Made-up',
              archimateType: 'Serving',
              'simplearchitecture:stored': 'x',
              empty: ' ',
              shape: { kept: true },
            },
          },
          {
            id: 'x2',
            source: 'shop',
            target: 'till',
            relation: 'Contains',
            metadata: { onlyContains: 'x' },
          },
          {
            id: 'x3',
            source: 'till',
            target: 'shop',
            relation: 'Relation',
            metadata: { shape: 'plain text elsewhere', count: 3 },
          },
        ],
      },
    });
    expect(relationshipViewFields(graph).map((field) => field.label)).toEqual([
      'Architecture state',
      'auth',
      'count',
      'Data',
      'Identity',
      'Identity Context',
      'owner',
      'protocol',
    ]);
  });

  it('has nothing to offer in a model without relationships', () => {
    const graph = buildModelGraph({ graph: { ...model.graph, edges: [] } });
    expect(relationshipViewFields(graph)).toEqual([]);
  });
});

describe('the address', () => {
  it('reads repeated names, ignoring blanks, repeats and very long ones', () => {
    const params = new URLSearchParams(
      `show=protocol&show=&show=protocol&show=a%26b&show=${'x'.repeat(101)}`,
    );
    expect(readShownProperties(params)).toEqual(['protocol', 'a&b']);
    const many = new URLSearchParams(Array.from({ length: 30 }, (_, i) => ['show', `k${i}`]));
    expect(readShownProperties(many)).toHaveLength(20);
  });

  it('keeps other parameters and clears cleanly', () => {
    const params = new URLSearchParams('depth=2&show=old');
    expect(shownPropertiesSearch(params, ['a&b', 'c'])).toBe('?depth=2&show=a%26b&show=c');
    expect(shownPropertiesSearch(new URLSearchParams('show=old'), [])).toBe('');
  });
});

describe('a viewpoint on the canvas', () => {
  it('with nothing selected, a line shows its label and nothing is grayed out', async () => {
    await open();
    await waitFor(() => {
      expect(labels()).toContain('Places orders');
    });
    expect(canvas().querySelectorAll('.is-grayed')).toHaveLength(0);
    expect(ticked()).toEqual([]);
  });

  it('shows the selected values in place of the label and grays out the rest', async () => {
    await open();
    await waitFor(() => {
      expect(labels()).toContain('Places orders');
    });
    pick('protocol');
    await waitFor(() => {
      expect(labels()).toContain('REST');
    });
    expect(labels()).not.toContain('Places orders');
    expect(customerLine().classList.contains('is-grayed')).toBe(false);
    expect(tillLine().classList.contains('is-grayed')).toBe(true);
    expect(currentLocation()).toContain('show=protocol');
    expect(ticked()).toEqual(['protocol']);

    // One of several is enough, and values come in the list's order.
    pick('auth');
    await waitFor(() => {
      expect(labels()).toContain('OAuth · REST');
    });
    pick('owner');
    await waitFor(() => {
      expect(tillLine().classList.contains('is-grayed')).toBe(false);
    });
    expect(labels()).toContain('Made-up team');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => {
      expect(labels()).toContain('Places orders');
    });
    expect(canvas().querySelectorAll('.is-grayed')).toHaveLength(0);
    expect(currentLocation()).not.toContain('show=');
  });

  it('a grayed-out line still lights up on hover and shows nothing', async () => {
    await open('&show=protocol');
    await waitFor(() => {
      expect(tillLine().classList.contains('is-grayed')).toBe(true);
    });
    fireEvent.mouseEnter(tillLine());
    await waitFor(() => {
      expect(tillLine().classList.contains('is-lit')).toBe(true);
    });
    expect(tillLine().classList.contains('is-grayed')).toBe(false);
    expect(document.querySelector('.edge-label.is-lit')).toBeNull();
  });

  it('moves nothing when the selection changes', async () => {
    await open();
    const positions = () =>
      [...canvas().querySelectorAll<HTMLElement>('.react-flow__node')].map(
        (node) => node.style.transform,
      );
    const before = positions();
    pick('protocol');
    await waitFor(() => {
      expect(labels()).toContain('REST');
    });
    expect(positions()).toEqual(before);
  });

  it('opens a shared link with the same viewpoint, ignoring what the model doesn’t have', async () => {
    await open('&show=protocol&show=made-up-missing');
    await waitFor(() => {
      expect(labels()).toContain('REST');
    });
    expect(ticked()).toEqual(['protocol']);
  });

  it('keeps the selection when moving to another element', async () => {
    await open('&show=protocol');
    await waitFor(() => {
      expect(labels()).toContain('REST');
    });
    const card = canvas().querySelector('.card[data-element-id="customer"] .card-main');
    fireEvent.click(card as HTMLElement, { detail: 2 });
    await waitFor(() => {
      expect(currentLocation()).toContain('/elements/customer?');
    });
    expect(currentLocation()).toContain('show=protocol');
  });

  it('keeps nothing of a selection in the browser’s storage', async () => {
    await open();
    pick('protocol');
    await waitFor(() => {
      expect(labels()).toContain('REST');
    });
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain('protocol');
  });

  it('says when a model has no Relations to choose from', async () => {
    const empty: JgfDocument = { graph: { ...model.graph, edges: [] } };
    stubApi(viewer, api(empty));
    renderAt(at());
    await screen.findByRole('region', { name: /^Diagram:/ });
    expect(within(viewpoints()).getByText('No Relations in this model yet.')).toBeDefined();
    expect(within(viewpoints()).queryByRole('checkbox')).toBeNull();
    expect(within(viewpoints()).queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  it('goes back to the canvas on Esc, without reaching the canvas’s own keys', async () => {
    await open();
    const box = viewpoints();
    const before = currentLocation();
    fireEvent.keyDown(within(box).getAllByRole('checkbox')[0] as HTMLElement, { key: '3' });
    expect(currentLocation()).toBe(before);
    fireEvent.keyDown(within(box).getAllByRole('checkbox')[0] as HTMLElement, { key: 'Escape' });
    // Always open: Esc leaves it in place and moves focus to the canvas.
    expect(screen.getByRole('group', { name: 'Show Viewpoints' })).toBe(box);
    expect(document.activeElement).toBe(canvas());
  });
});

describe('the line rules', () => {
  const member = (metadata: Record<string, unknown>, id = 'm1') => ({
    id,
    source: 'a',
    target: 'b',
    type: 'Relation' as const,
    architectureState: 'Current' as const,
    metadata,
  });
  const one = (metadata: Record<string, unknown>, label?: string) => {
    const [link] = mergeRelationships([{ ...member(metadata), ...(label ? { label } : {}) }]);
    return link as CanvasLink;
  };

  it('never reads an inherited member for a key such as constructor', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(linkText(one({}, 'Made-up'), [key])).toBe('');
      expect(isGrayed(one({}), [key])).toBe(true);
    }
    expect(linkText(one({ constructor: 'Made-up' }), ['constructor'])).toBe('Made-up');
    expect(isGrayed(one({ constructor: 'Made-up' }), ['constructor'])).toBe(false);
  });

  it('counts 0 and false as values, and blank text, null, lists and objects as none', () => {
    expect(linkText(one({ a: 0, b: false }), ['a', 'b'])).toBe('0 · false');
    expect(isGrayed(one({ a: 0 }), ['a'])).toBe(false);
    expect(isGrayed(one({ a: false }), ['a'])).toBe(false);
    for (const a of ['', '   ', null, ['x'], { x: 'y' }]) {
      expect(isGrayed(one({ a }), ['a'])).toBe(true);
      expect(linkText(one({ a }, 'Made-up'), ['a'])).toBe('');
    }
    expect(linkText(one({ a: '  REST ' }), ['a'])).toBe('REST');
  });

  it('shows a label with nothing selected, and every line has an Architecture state', () => {
    expect(linkText(one({ a: 'x' }, 'Made-up'))).toBe('Made-up');
    expect(linkText(one({ a: 'x' }))).toBe('');
    expect(isGrayed(one({}), [])).toBe(false);
    expect(linkText(one({}), ['architectureState'])).toBe('Current');
    expect(isGrayed(one({}), ['architectureState'])).toBe(false);
    expect(linkText(one({ architectureState: 'Made-up' }), ['architectureState'])).toBe('Current');
  });

  it('grays a merged line only if none of them has a selected property, and counts it', () => {
    const merged = (first: Record<string, unknown>, second: Record<string, unknown>) =>
      mergeRelationships([member(first, 'm1'), member(second, 'm2')])[0] as CanvasLink;
    expect(linkText(merged({ a: 'x' }, {}), ['a'])).toBe('×2');
    expect(isGrayed(merged({ a: 'x' }, {}), ['a'])).toBe(false);
    expect(isGrayed(merged({}, { a: 'x' }), ['a'])).toBe(false);
    expect(isGrayed(merged({}, {}), ['a'])).toBe(true);
    expect(linkText(merged({}, {}), ['a'])).toBe('×2');
  });

  it('leaves Contains alone, whatever it holds', () => {
    const [link] = mergeRelationships([
      { ...member({ a: 'x' }), type: 'Contains', label: 'Made-up' },
    ]);
    expect(linkText(link as CanvasLink, ['a'])).toBe('Made-up');
    expect(isGrayed(link as CanvasLink, ['a'])).toBe(false);
    const [plain] = mergeRelationships([{ ...member({}), type: 'Contains' }]);
    expect(isGrayed(plain as CanvasLink, ['a'])).toBe(false);
  });

  it('lists an own key named constructor', () => {
    const graph = buildModelGraph({
      graph: {
        ...model.graph,
        edges: [
          {
            id: 'c1',
            source: 'shop',
            target: 'till',
            relation: 'Relation',
            metadata: { constructor: 'x', flag: false, zero: 0 },
          },
        ],
      },
    });
    expect(relationshipViewFields(graph).map((field) => field.key)).toEqual([
      'architectureState',
      'constructor',
      'data',
      'flag',
      'identity',
      'identityContext',
      'zero',
    ]);
  });

  it('offers Source to target data and Target to source data as one choice, Data, and never Data kept from before', () => {
    const graph = buildModelGraph({
      graph: {
        ...model.graph,
        edges: [
          {
            id: 'c1',
            source: 'shop',
            target: 'till',
            relation: 'Relation',
            metadata: { sourceToTargetData: ['a'], targetToSourceData: ['b'], data: 'c' },
          },
        ],
      },
    });
    const fields = relationshipViewFields(graph);
    expect(fields.filter((field) => /data/i.test(field.key))).toEqual([
      { key: 'data', label: 'Data' },
    ]);
  });

  // The element filter's exclusions were read for relationships too. On a relationship,
  // `functions` is an ordinary custom key that the form accepts and the panel lists.
  it('offers a custom key named functions, which the form accepts', () => {
    const graph = buildModelGraph({
      graph: {
        ...model.graph,
        edges: [
          {
            id: 'c1',
            source: 'shop',
            target: 'till',
            relation: 'Relation',
            metadata: { functions: 'Made-up' },
          },
        ],
      },
    });
    expect(relationshipViewFields(graph).map((field) => field.key)).toContain('functions');
  });

  it('still leaves out a list named functions', () => {
    const graph = buildModelGraph({
      graph: {
        ...model.graph,
        edges: [
          {
            id: 'c1',
            source: 'shop',
            target: 'till',
            relation: 'Relation',
            metadata: { functions: ['Made-up'] },
          },
        ],
      },
    });
    expect(relationshipViewFields(graph).map((field) => field.key)).not.toContain('functions');
  });
});

describe('Data in a viewpoint', () => {
  /** The lines of each label on the canvas, sorted by their text. */
  const labelLines = () =>
    [...document.querySelectorAll('.edge-label')]
      .map((label) => [...label.querySelectorAll('.t')].map((part) => part.textContent))
      .sort((a, b) => (a.join('\n') < b.join('\n') ? -1 : 1));

  it('shows Source to target data and Target to source data under the other values, and grays out the rest', async () => {
    const edges = (model.graph.edges ?? []).map((edge) =>
      edge.source === 'customer'
        ? {
            ...edge,
            metadata: { ...edge.metadata, targetToSourceData: ['Order numbers', 'Receipts'] },
          }
        : edge,
    );
    await open('&show=data&show=protocol', { graph: { ...model.graph, edges } });
    await waitFor(() => {
      // Each list's line: its arrow (pointing the way the line runs), its name for screen readers,
      // its values.
      expect(labelLines()).toContainEqual([
        'REST',
        expect.stringMatching(/^. Customer to Web Shop: Places orders$/),
        expect.stringMatching(/^. Web Shop to Customer: Order numbers, Receipts$/),
      ]);
    });
    // The till's line has neither: gray, and its label gives way.
    expect(tillLine().classList.contains('is-grayed')).toBe(true);
  });

  it('leaves out an empty part, and the other keeps its arrow', () => {
    const relationship = (metadata: Record<string, unknown>) => ({
      id: 'r',
      source: 'a',
      target: 'b',
      type: 'Relation' as const,
      architectureState: 'Target' as const,
      metadata,
    });
    for (const [metadata, text] of [
      [
        { sourceToTargetData: ['Orders', 'Invoices'], targetToSourceData: ['Order ids'] },
        '→ Orders, Invoices\n← Order ids',
      ],
      [{ sourceToTargetData: ['Orders'] }, '→ Orders'],
      [{ targetToSourceData: [' Order\n  ids '] }, '← Order ids'],
      [{ sourceToTargetData: [], targetToSourceData: ['  '] }, ''],
      [{ data: 'From before', sourceToTargetData: ['Orders'] }, '→ Orders'],
    ] as const) {
      const [link] = mergeRelationships([relationship(metadata)]);
      if (!link) throw new Error('no link');
      expect(linkText(link, ['data'])).toBe(text);
      expect(isGrayed(link, ['data'])).toBe(text === '');
      // Other values go first, on one line.
      expect(linkText(link, ['data', 'architectureState'])).toBe(
        text === '' ? 'Target' : `Target\n${text}`,
      );
    }
  });

  it('reads a single text as one value, and counts blanks and objects as not having it', () => {
    const relationship = (value: unknown) => ({
      id: 'r',
      source: 'a',
      target: 'b',
      type: 'Relation' as const,
      architectureState: 'Current' as const,
      metadata: { sourceToTargetData: value, targetToSourceData: value },
    });
    for (const [value, text] of [
      [['Orders', 'Bills'], '→ Orders, Bills\n← Orders, Bills'],
      ['Orders', '→ Orders\n← Orders'],
      ['  ', ''],
      [[], ''],
      [['  ', ''], ''],
      [[{ a: 1 }], ''],
      [{ a: 1 }, ''],
      [[1, 'a'], '→ 1, a\n← 1, a'],
    ] as const) {
      const [link] = mergeRelationships([relationship(value)]);
      if (!link) throw new Error('no link');
      expect(isGrayed(link, ['data'])).toBe(text === '');
      expect(linkText(link, ['data'])).toBe(text);
    }
  });

  it('keeps a label on one line', () => {
    const [link] = mergeRelationships([
      {
        id: 'r',
        source: 'a',
        target: 'b',
        type: 'Relation' as const,
        architectureState: 'Current' as const,
        label: 'Sends\n  orders',
        metadata: {},
      },
    ]);
    if (!link) throw new Error('no link');
    expect(linkText(link)).toBe('Sends orders');
  });

  it('merges Relations whatever their Data, and keeps two-way lines apart', () => {
    const relation = (id: string, data: string, twoWay = false) => ({
      id,
      source: 'a',
      target: 'b',
      type: 'Relation' as const,
      architectureState: 'Current' as const,
      metadata: { sourceToTargetData: data },
      ...(twoWay ? { twoWay } : {}),
    });
    const merged = mergeRelationships([
      relation('f1', 'Orders'),
      relation('p1', ''),
      relation('f2', 'Invoices'),
      relation('w', 'Orders', true),
    ]);
    expect(merged.map((link) => [link.twoWay, link.count])).toEqual([
      [false, 3],
      [true, 1],
    ]);
    expect(merged.map((link) => linkText(link, ['data']))).toEqual(['×3', '→ Orders']);
  });

  it('leaves Contains out of it', async () => {
    const edges = [
      ...(model.graph.edges ?? []),
      { id: 'c1', source: 'till', target: 'shop', relation: 'Contains', label: 'Made-up' },
    ];
    await open('&show=data', { graph: { ...model.graph, edges } });
    await waitFor(() => {
      expect(labels()).toContainEqual(
        expect.stringMatching(/Customer to Web Shop: Places orders$/),
      );
    });
    expect(canvas().querySelectorAll('.is-grayed').length).toBeGreaterThan(0);
    const contains = [...canvas().querySelectorAll('.react-flow__edge')].filter((edge) =>
      edge.getAttribute('aria-label')?.includes(' contains '),
    );
    for (const edge of contains) expect(edge.classList.contains('is-grayed')).toBe(false);
  });

  it('is one choice, Data, for both parts', async () => {
    await open();
    const choices = within(viewpoints())
      .getAllByRole('checkbox')
      .map((box) => box.closest('label')?.textContent);
    expect(choices).toContain('Data');
    expect(choices).not.toContain('Source to target data');
    expect(choices).not.toContain('Target to source data');
  });
});

describe('the address', () => {
  it('ignores hostile values without an error, and writes them back encoded', async () => {
    const hostile = encodeURIComponent('<img src=x onerror=alert(1)>');
    await open(
      `&show=${hostile}&show=__proto__&show=constructor&show=%E0%A4%A&show=%00&show=protocol`,
    );
    await waitFor(() => {
      expect(labels()).toContain('REST');
    });
    expect(ticked()).toEqual(['protocol']);
    expect(document.querySelector('img[src="x"]')).toBeNull();
    pick('auth');
    await waitFor(() => {
      expect(currentLocation()).toContain('show=auth');
    });
    // A tick writes only what this model has.
    expect(currentLocation()).not.toContain('onerror');
    expect(currentLocation()).not.toContain('__proto__');
  });

  it('keeps the selection through depth and the catalog, and leaves storage alone', async () => {
    await open('&show=protocol');
    await waitFor(() => {
      expect(labels()).toContain('REST');
    });
    fireEvent.keyDown(canvas(), { key: '2' });
    await waitFor(() => {
      expect(currentLocation()).toContain('depth=2');
    });
    expect(currentLocation()).toContain('show=protocol');
    fireEvent.click(screen.getByRole('button', { name: 'Catalog' }));
    await waitFor(() => {
      expect(currentLocation()).toContain('view=catalog');
    });
    expect(currentLocation()).toContain('show=protocol');
    fireEvent.click(screen.getByRole('button', { name: 'Canvas' }));
    await waitFor(() => {
      expect(currentLocation()).not.toContain('view=catalog');
    });
    expect(currentLocation()).toContain('show=protocol');
    const stored = JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]);
    expect(stored).not.toContain('protocol');
  });

  it('keeps the selection on the link into Modelling', async () => {
    stubApi(modellerAndViewer, api());
    renderAt(at('&show=protocol'));
    await cardCount(6);
    const link = await screen.findByRole('link', { name: 'Open in Modelling' });
    expect(link.getAttribute('href')).toContain('show=protocol');
  });

  // A tick past the cap (or on a stored key over 100 characters) bounced back with no word.
  it('says why no more can be ticked past the cap of 20', async () => {
    const metadata = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${10 + i}`, 'x']));
    const many: JgfDocument = {
      graph: {
        ...model.graph,
        edges: (model.graph.edges ?? []).map((edge) =>
          edge.source === 'customer' ? { ...edge, metadata } : edge,
        ),
      },
    };
    const show = Object.keys(metadata)
      .slice(0, 20)
      .map((key) => `&show=${key}`)
      .join('');
    await open(show, many);
    expect(ticked()).toHaveLength(20);
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'k30' }).disabled).toBe(true);
    expect(
      screen.getByText('At most 20 properties at a time.').closest('[role="status"]'),
    ).not.toBeNull();
    // A ticked box can still be cleared, and that frees the others.
    const k10 = screen.getByRole<HTMLInputElement>('checkbox', { name: 'k10' });
    expect(k10.disabled).toBe(false);
    fireEvent.click(k10);
    await waitFor(() => {
      expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'k30' }).disabled).toBe(false);
    });
  });

  it('says why a stored key over 100 characters cannot be ticked', async () => {
    const long = 'k'.repeat(101);
    const document: JgfDocument = {
      graph: {
        ...model.graph,
        edges: (model.graph.edges ?? []).map((edge) =>
          edge.source === 'customer' ? { ...edge, metadata: { [long]: 'x' } } : edge,
        ),
      },
    };
    await open('', document);
    const box = screen.getByRole<HTMLInputElement>('checkbox', {
      name: `${long} (name too long to select)`,
    });
    expect(box.disabled).toBe(true);
  });
});

describe('the selector for a keyboard user', () => {
  it('keeps focus on a box after ticking it', async () => {
    await open();
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'protocol' });
    box.focus();
    fireEvent.click(box);
    await waitFor(() => {
      expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'protocol' }).checked).toBe(
        true,
      );
    });
    expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'protocol' }));
  });

  // Clear removes itself while it has focus, so focus fell out of the list to the page.
  it('keeps focus in the selector after Clear', async () => {
    await open('&show=protocol');
    const clear = screen.getByRole('button', { name: 'Clear' });
    clear.focus();
    fireEvent.click(clear);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
    });
    expect(document.querySelector('.line-props')?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(within(viewpoints()).getAllByRole('checkbox')[0]);
  });
});

describe('Show Viewpoints, always open', () => {
  const panel = () => screen.getByRole('group', { name: 'Show Viewpoints' });

  it('shows its choices at once, with no button to open or close them', async () => {
    await open();
    expect(screen.queryByRole('button', { name: /^Show Viewpoints/ })).toBeNull();
    const boxes = within(panel()).getAllByRole('checkbox');
    expect(boxes.map((box) => box.closest('label')?.textContent)).toContain('protocol');
    expect(panel().hasAttribute('aria-expanded')).toBe(false);
    expect(within(panel()).queryByRole('button', { name: 'Clear' })).toBeNull();
    // Nothing closes it: a press on the canvas and Tab out leave the choices where they are.
    fireEvent.mouseDown(canvas());
    fireEvent.blur(boxes[0] as HTMLElement, { relatedTarget: canvas() });
    expect(within(panel()).getAllByRole('checkbox')).toHaveLength(boxes.length);
  });

  it('has Clear in its header while anything is selected', async () => {
    await open('&show=protocol');
    const clear = within(panel()).getByRole('button', { name: 'Clear' });
    expect(clear.closest('.line-props-head')).not.toBeNull();
    expect(document.getElementById('sv-title')?.closest('.line-props-head')).toBe(
      clear.closest('.line-props-head'),
    );
  });

  it('moves focus to the canvas on Esc, with the selection unchanged', async () => {
    await open('&show=protocol');
    const box = within(panel()).getByRole('checkbox', { name: 'auth' });
    box.focus();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(document.activeElement).toBe(canvas());
    expect(currentLocation()).toContain('show=protocol');
    expect(
      within(panel()).getByRole<HTMLInputElement>('checkbox', { name: 'protocol' }).checked,
    ).toBe(true);
  });

  it('keeps the canvas keys waiting while focus is in it', async () => {
    await open();
    const box = within(panel()).getByRole('checkbox', { name: 'protocol' });
    box.focus();
    const before = currentLocation();
    for (const key of ['3', 't', 'm', 'ArrowRight', '/']) fireEvent.keyDown(box, { key });
    expect(currentLocation()).toBe(before);
    expect(document.activeElement).toBe(box);
  });

  it('keeps the cap message outside the part that scrolls', async () => {
    const metadata = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${10 + i}`, 'x']));
    const many: JgfDocument = {
      graph: {
        ...model.graph,
        edges: (model.graph.edges ?? []).map((edge) =>
          edge.source === 'customer' ? { ...edge, metadata } : edge,
        ),
      },
    };
    const show = Object.keys(metadata)
      .slice(0, 20)
      .map((key) => `&show=${key}`)
      .join('');
    await open(show, many);
    const note = within(panel()).getByText('At most 20 properties at a time.');
    expect(note.closest('[role="status"]')).not.toBeNull();
    expect(note.closest('.line-props-list')).toBeNull();
    expect(
      within(panel()).getByRole('checkbox', { name: 'k30' }).closest('.line-props-list'),
    ).not.toBeNull();
  });

  it('shows the canvas notices beside it, in one column after it', async () => {
    stubApi(viewer, api());
    renderAt(`/viewing/models/${bakeryId}/elements/lonely?depth=1`);
    const notice = await within(
      await screen.findByRole('region', { name: /^Diagram:/ }),
    ).findByText('No relationships. This element stands alone.');
    const notices = notice.closest('.canvas-notices');
    expect(notices).not.toBeNull();
    expect(notices?.parentElement?.classList.contains('canvas-top')).toBe(true);
    // Show Viewpoints, then Group by, in one column before the notices.
    const column = panel().parentElement as HTMLElement;
    expect(column.classList.contains('canvas-panels')).toBe(true);
    expect(column.parentElement).toBe(notices?.parentElement);
    expect(column.lastElementChild?.matches('[role="radiogroup"]')).toBe(true);
    expect(
      column.compareDocumentPosition(notices as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe('cards clear of Show Viewpoints and Group by', () => {
  // jsdom has no layout: the panels' column gets the box it would have, 12px in from the corner
  // (the canvas itself is at the screen's corner): as wide as the longest choice in either panel
  // (160 to 240px), each panel 24px a choice and at most 10 before its list scrolls, 8px apart.
  const panelBox = () => {
    const panels = [...document.querySelectorAll('.canvas-panels > .line-props')];
    let longest = 0;
    let height = 0;
    for (const each of panels) {
      const labels = [...each.querySelectorAll('.line-props-list label')];
      longest = Math.max(longest, ...labels.map((label) => label.textContent.length));
      height += 32 + 24 * Math.min(labels.length, 10);
    }
    const width = Math.min(240, Math.max(160, 40 + 6 * longest));
    return { x: 12, y: 12, width, height: height + 8 * Math.max(0, panels.length - 1) };
  };
  /** The canvas's size: a laptop's, unless a test sets a smaller one before opening. */
  let canvasSize = { width: 764, height: 560 };
  beforeEach(() => {
    canvasSize = { width: 764, height: 560 };
    const real = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect')
      ?.value as (this: Element) => DOMRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (!this.classList.contains('canvas-panels')) return real.call(this);
        const { x, y, width, height } = panelBox();
        return {
          x,
          y,
          width,
          height,
          left: x,
          top: y,
          right: x + width,
          bottom: y + height,
        } as DOMRect;
      });
    // React Flow reads the canvas's size from its own box.
    const size = (name: 'offsetWidth' | 'offsetHeight', pixels: () => number) => {
      const real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get(this: HTMLElement) {
          return this.classList.contains('react-flow__renderer')
            ? pixels()
            : (real?.get?.call(this) as number);
        },
      });
      onTestFinished(() => {
        if (real) Object.defineProperty(HTMLElement.prototype, name, real);
      });
    };
    size('offsetWidth', () => canvasSize.width);
    size('offsetHeight', () => canvasSize.height);
    onTestFinished(() => {
      spy.mockRestore();
    });
  });

  const transform = () =>
    canvas().querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? '';
  /** Waits until the canvas's pan and zoom stop changing (a fit may still be running). */
  async function settled() {
    let before = transform();
    for (let tries = 0; tries < 30; tries++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
      const now = transform();
      if (now === before && tries > 1) return;
      before = now;
    }
  }
  /** A card's box on the screen. */
  const onScreen = (id: string) => {
    const node = canvas()
      .querySelector(`.card[data-element-id="${id}"]`)
      ?.closest<HTMLElement>('.react-flow__node') as HTMLElement;
    const [x = 0, y = 0] =
      /translate\(([-\d.]+)px, ?([-\d.]+)px\)/.exec(node.style.transform)?.slice(1).map(Number) ??
      [];
    const [tx = 0, ty = 0] =
      /translate\(([-\d.]+)px, ?([-\d.]+)px\)/.exec(transform())?.slice(1).map(Number) ?? [];
    const zoom = Number(/scale\(([-\d.]+)\)/.exec(transform())?.[1] ?? 1);
    const width = (parseFloat(node.style.width) || 168) * zoom;
    const height = (parseFloat(node.style.height) || 44) * zoom;
    return { left: tx + x * zoom, top: ty + y * zoom, width, height };
  };
  const underPanel = (box: ReturnType<typeof onScreen>) =>
    box.left < panelBox().x + panelBox().width &&
    box.left + box.width > panelBox().x &&
    box.top < panelBox().y + panelBox().height &&
    box.top + box.height > panelBox().y;
  const ids = ['customer', 'ordering', 'shop', 'oven/planner #1', 'till', 'server'];

  it('fits a small canvas with no card under the panel, also on 0', async () => {
    canvasSize = { width: 420, height: 360 };
    await open();
    await settled();
    for (const id of ids) expect(underPanel(onScreen(id)), id).toBe(false);
    // Panned (80px a step) until a card is under it, then fitted again with 0.
    const anyUnder = () => ids.some((id) => underPanel(onScreen(id)));
    for (let step = 0; step < 8 && !anyUnder(); step++) {
      fireEvent.keyDown(canvas(), { key: step % 2 ? 'ArrowDown' : 'ArrowRight', shiftKey: true });
    }
    expect(anyUnder()).toBe(true);
    fireEvent.keyDown(canvas(), { key: '0' });
    await settled();
    for (const id of ids) expect(underPanel(onScreen(id)), id).toBe(false);
  });

  it('pans a card that gets keyboard focus out from under the panel', async () => {
    await open();
    await settled();
    // Pan (80px a step) until the shop's card is under the panel.
    const start = onScreen('shop');
    const across = Math.ceil((start.left - (panelBox().x + panelBox().width - 20)) / 80);
    const down = Math.ceil((start.top - (panelBox().y + panelBox().height - 20)) / 80);
    for (let step = 0; step < Math.abs(across); step++) {
      fireEvent.keyDown(canvas(), { key: across > 0 ? 'ArrowRight' : 'ArrowLeft', shiftKey: true });
    }
    for (let step = 0; step < Math.abs(down); step++) {
      fireEvent.keyDown(canvas(), { key: down > 0 ? 'ArrowDown' : 'ArrowUp', shiftKey: true });
    }
    expect(underPanel(onScreen('shop'))).toBe(true);
    const main = canvas().querySelector<HTMLElement>('.card[data-element-id="shop"] .card-main');
    // Focus from a press of the pointer doesn't pan: the card is under the pointer.
    fireEvent.pointerDown(main as HTMLElement);
    act(() => {
      main?.focus();
    });
    await settled();
    expect(underPanel(onScreen('shop'))).toBe(true);
    // Focus after a key does.
    act(() => {
      main?.blur();
    });
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      main?.focus();
    });
    await settled();
    expect(underPanel(onScreen('shop'))).toBe(false);
  });

  /** Watches what the canvas observes for size, so a test can say a box changed size. */
  function watchSizes() {
    const watched: { target: Element; tell: () => void }[] = [];
    class Watching {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const tell = () => {
          const contentRect = { x: 0, y: 0, width: 1000, height: 700 } as DOMRectReadOnly;
          this.callback([{ target, contentRect } as ResizeObserverEntry], this);
        };
        watched.push({ target, tell });
        tell();
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', Watching);
    return () => {
      for (const { target, tell } of watched) {
        if (target.classList.contains('canvas-panels')) act(tell);
      }
    };
  }

  /** The canvas, with the defined properties answered only when the test lets them. */
  async function openWithLateProperties() {
    let answer = () => {};
    const late = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const definitions = Array.from({ length: 24 }, (_, i) => ({
      key: `made-up-${String(i)}`,
      name: `Made-up property with a longer name ${String(i)}`,
      kind: 'text',
      fromModels: false,
      version: 1,
    }));
    stubApi(
      viewer,
      ({ url }) =>
        url === '/api/properties'
          ? late.then(() => Response.json({ properties: definitions }))
          : undefined,
      api(),
    );
    renderAt(at());
    await cardCount(6);
    await settled();
    return async () => {
      answer();
      await waitFor(() => {
        expect(
          document.querySelectorAll('.line-props input[type="checkbox"]').length,
        ).toBeGreaterThan(20);
      });
    };
  }

  it('fits again when the panel grows before the canvas is moved', async () => {
    const sizeChanged = watchSizes();
    const properties = await openWithLateProperties();
    for (const id of ids) expect(underPanel(onScreen(id)), id).toBe(false);
    const before = transform();
    await properties();
    // Grown, the panel would cover cards where the first fit left them.
    expect(ids.some((id) => underPanel(onScreen(id)))).toBe(true);
    sizeChanged();
    await settled();
    expect(transform()).not.toBe(before);
    for (const id of ids) expect(underPanel(onScreen(id)), id).toBe(false);
  });

  it('leaves the view alone when the panel grows after the canvas was moved', async () => {
    const sizeChanged = watchSizes();
    const properties = await openWithLateProperties();
    fireEvent.keyDown(canvas(), { key: 'ArrowLeft', shiftKey: true });
    await settled();
    const moved = transform();
    await properties();
    sizeChanged();
    await settled();
    expect(transform()).toBe(moved);
  });
});

describe('the gray look', () => {
  // jsdom applies rules in order only. The rules compared here have the same specificity, so their
  // order is what decides in a browser too.
  const lineWith = (classes: string) => {
    const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    edge.setAttribute('class', `react-flow__edge ${classes}`);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'react-flow__edge-path');
    edge.append(path);
    document.body.append(edge);
    onTestFinished(() => {
      edge.remove();
    });
    return { opacity: getComputedStyle(edge).opacity, width: getComputedStyle(path).strokeWidth };
  };
  const labelWith = (classes: string) => {
    const label = document.createElement('div');
    label.className = `edge-label ${classes}`;
    document.body.append(label);
    onTestFinished(() => {
      label.remove();
    });
    return getComputedStyle(label).opacity;
  };
  const styled = () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(
      join(import.meta.dirname, '../src/styles/explorer.css'),
      'utf8',
    );
    document.head.append(style);
    onTestFinished(() => {
      style.remove();
    });
  };

  it('a dimmed line stays dimmed whether or not it is also gray', () => {
    styled();
    expect(lineWith('is-dim').opacity).toBe('0.15');
    expect(lineWith('is-dim is-grayed').opacity).toBe('0.15');
    expect(lineWith('is-grayed').opacity).toBe('0.4');
  });

  it('a gray line is thin whatever its state, and its count fades with it', () => {
    styled();
    expect(lineWith('is-grayed is-target').width).toBe('1');
    expect(lineWith('is-target').width).toBe('2');
    expect(labelWith('is-grayed')).toBe('0.55');
    expect(labelWith('is-grayed is-dim')).toBe('0.35');
  });

  it('marks the count of a merged gray line', async () => {
    await open('&show=protocol');
    const count = () =>
      [...document.querySelectorAll('.edge-label')].find((l) => l.textContent === '×2');
    await waitFor(() => {
      expect(count()?.classList.contains('is-grayed')).toBe(true);
    });
  });
});
