import type {
  ImportOefModelResult,
  JgfValidationResult,
  MeResponse,
  ModelSummary,
  OefMappingReport,
  Role,
} from '@simplearchitecture/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bakerySummary, pilotSummary } from './fixtures';
import {
  admin,
  currentLocation,
  everyRole,
  expectNoSeriousAxeViolations,
  modeller,
  renderAt,
  stubApi,
  userWith,
  viewer,
  type Handler,
} from './helpers';

/** Each role opens its own space only: where people land, and which links they are shown. */

const adminModeller = userWith('Admin', 'Modeller');
const adminViewer = userWith('Admin', 'Viewer');

afterEach(() => {
  vi.restoreAllMocks();
});

const importedSummary: ModelSummary = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Imported landscape',
  createdAt: '2026-10-27T10:00:00.000Z',
  createdBy: { id: 'u1', name: 'Alex Morgan' },
  nodeCount: 2,
  edgeCount: 0,
};

const report: OefMappingReport = {
  elements: {
    total: 2,
    mapped: { Stakeholder: 0, Business: 0, Application: 2, Infrastructure: 0, Other: 0 },
    mappedByElementType: {},
    folded: {},
    skipped: {},
  },
  functions: {
    folded: 1,
    hosts: 1,
    foldedWithDetailsNotCarried: 0,
    duplicateEntries: 0,
    entriesTruncated: 0,
    entriesNotAdded: 0,
    keptAsNodes: [{ id: 'fn-9', name: 'Rate calculation' }],
  },
  relationships: {
    total: 0,
    mapped: { Relation: 0, Contains: 0 },
    skipped: {},
    foldedEnds: { count: 0, listed: [], truncated: false },
  },
  properties: {
    mapped: {},
    keptAsCustom: {},
    valuesTranslated: 0,
    valuesNotTranslated: {},
    defaultsApplied: {},
    onRelationships: { mapped: {}, defaultsApplied: {}, keptAsCustom: {} },
    renamedKeys: 0,
    unknownDefinitions: 0,
  },
  viewsSkipped: 0,
  organizationItemsSkipped: 0,
};

const validation: JgfValidationResult = {
  valid: true,
  summary: {
    nodes: {
      total: 2,
      byType: { Stakeholder: 0, Business: 0, Application: 2, Infrastructure: 0, Other: 0 },
    },
    edges: { total: 0, byRelation: { Relation: 0, Contains: 0 } },
  },
  errorCount: 0,
  warningCount: 1,
  errors: [],
  warnings: [
    {
      severity: 'warning',
      code: 'non-iso-country',
      message: 'Made-up warning about an element',
      nodeId: 'n-4',
      field: 'metadata.supplierHqCountry',
    },
  ],
  truncated: false,
};

const imported: ImportOefModelResult = { model: importedSummary, report, validation };

/** The Admin → Models API with these models: list, export, import, create and delete. */
function modelsApi(models: ModelSummary[] = [bakerySummary, pilotSummary]): Handler {
  return ({ url, method }) => {
    if (url === '/api/models' && method === 'GET') return Response.json({ models });
    if (url === '/api/admin/models/damaged') return Response.json({ models: [] });
    if (url === `/api/models/${bakerySummary.id}` && method === 'GET') {
      return Response.json({ graph: { label: bakerySummary.name, nodes: {}, edges: [] } });
    }
    if (url === '/api/models/import/oef') return Response.json(imported, { status: 201 });
    if (url === '/api/models/new') {
      return Response.json(
        { model: { ...importedSummary, name: 'Made-up new model', nodeCount: 0 } },
        { status: 201 },
      );
    }
    if (url.startsWith('/api/models/') && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return undefined;
  };
}

/** Every link on the page into Viewing or Modelling (the header's spaces aside). */
function modelLinks(root: ParentNode = screen.getByRole('main')): (string | null)[] {
  return [...root.querySelectorAll('a')]
    .map((link) => link.getAttribute('href'))
    .filter((href) => /^\/(viewing|modelling)(\/|$)/.test(href ?? ''));
}

async function openModels(me: MeResponse, models?: ModelSummary[]) {
  stubApi(me, modelsApi(models));
  renderAt('/admin/models');
  await screen.findByRole('button', { name: 'Delete Bakery landscape' });
}

async function importFile(): Promise<HTMLElement> {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error('no file input');
  fireEvent.change(input, {
    target: { files: [new File(['<model/>'], 'made-up.xml', { type: 'application/xml' })] },
  });
  const heading = await screen.findByRole('heading', { name: 'Imported “Imported landscape”' });
  return heading.closest('section') as HTMLElement;
}

async function createModel(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'New model' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Made-up new model' } });
  fireEvent.click(within(dialog).getByRole('button', { name: /^Create/ }));
  const heading = await screen.findByRole('heading', { name: 'Created “Made-up new model”' });
  return heading.closest('section') as HTMLElement;
}

describe('the start page', () => {
  it.each([
    [['Viewer'], '/viewing'],
    [['Modeller'], '/modelling'],
    [['Admin'], '/admin/models'],
    [['Modeller', 'Viewer'], '/viewing'],
    [['Admin', 'Modeller'], '/modelling'],
    [['Admin', 'Viewer'], '/viewing'],
  ] as [Role[], string][])('of %j is their first space', async (roles, path) => {
    stubApi(userWith(...roles), modelsApi());
    renderAt('/');
    await screen.findByRole('heading', { level: 1, name: 'Models' });
    expect(currentLocation()).toBe(path);
  });
});

describe('a link to a model in a space the user lacks', () => {
  const rest = `models/${bakerySummary.id}/views/made-up%2Fview?show=k&show=a%20b`;

  it.each([
    ['a Modeller', modeller, 'viewing', 'modelling', 'Modelling'],
    ['a Viewer', viewer, 'modelling', 'viewing', 'Viewing'],
    ['an Admin who models', adminModeller, 'viewing', 'modelling', 'Modelling'],
    ['an Admin who views', adminViewer, 'modelling', 'viewing', 'Viewing'],
  ])('leads %s from /%s to the same address in /%s', async (_who, me, from, to, label) => {
    stubApi(me);
    renderAt(`/${from}/${rest}`);
    const link = await screen.findByRole('link', { name: `Open in ${label}` });
    expect(link.getAttribute('href')).toBe(`/${to}/${rest}`);
    // Never by itself.
    expect(currentLocation()).toBe(`/${from}/${rest}`);
    expect(screen.queryByRole('link', { name: /^Go to/ })).toBeNull();
    await expectNoSeriousAxeViolations();
  });

  it.each(['viewing', 'modelling'])('leads an Admin from /%s to Admin', async (from) => {
    stubApi(admin);
    renderAt(`/${from}/${rest}`);
    const link = await screen.findByRole('link', { name: 'Go to Admin' });
    expect(link.getAttribute('href')).toBe('/admin');
    expect(screen.queryByRole('link', { name: /^Open in/ })).toBeNull();
  });

  it('says which role the space is for', async () => {
    stubApi(modeller);
    renderAt('/viewing');
    await screen.findByRole('heading', { level: 1, name: "You don't have access to Viewing" });
    expect(screen.getByRole('main').textContent).toContain(
      "Viewing is for people with the Viewer role. You're signed in as Alex Morgan (Modeller).",
    );
  });
});

describe('Admin → Models for someone with the Admin role only', () => {
  it('shows names as text, with no Open, and keeps Export and Delete', async () => {
    await openModels(admin);
    expect(screen.getByText('Bakery landscape', { selector: 'span' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^Open / })).toBeNull();
    expect(modelLinks()).toEqual([]);
    expect(screen.getByRole('button', { name: 'Export Bakery landscape' })).toBeTruthy();
    // Only the script focuses a name: it is no tab stop.
    expect(screen.getByText('Bakery landscape', { selector: 'span' }).tabIndex).toBe(-1);
    await expectNoSeriousAxeViolations();
  });

  it('exports a model', async () => {
    const saved: string[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: () => 'blob:made-up',
        revokeObjectURL: () => undefined,
      }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    await openModels(admin);
    fireEvent.click(screen.getByRole('button', { name: 'Export Bakery landscape' }));
    await waitFor(() => {
      expect(saved).toEqual(['Bakery landscape.json']);
    });
  });

  it('shows an import result with no link into a model', async () => {
    await openModels(admin);
    const panel = await importFile();
    expect(panel.textContent).toContain('Made-up warning about an element');
    expect(panel.textContent).toContain('Rate calculation');
    expect(modelLinks()).toEqual([]);
    expect(within(panel).queryByRole('link', { name: /^Open/ })).toBeNull();
    await expectNoSeriousAxeViolations();
  });

  it('says who can fill a new model', async () => {
    await openModels(admin);
    const panel = await createModel();
    expect(panel.textContent).toContain(
      'An empty model. Someone with the Modeller role can add its first element.',
    );
    expect(modelLinks()).toEqual([]);
    await expectNoSeriousAxeViolations();
  });

  it('moves focus to the next name after a delete, and to the title after the last', async () => {
    await openModels(admin);
    const remove = async (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: `Delete ${name}` }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete model' }));
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: `Delete ${name}` })).toBeNull();
      });
    };
    await remove('Bakery landscape');
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByText('Payments pilot', { selector: 'span' }));
    });
    await remove('Payments pilot');
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1, name: 'Models' }),
      );
    });
  });
});

describe('Admin → Models for someone with other roles too', () => {
  it.each([
    ['Admin and Modeller', adminModeller, 'modelling', true],
    ['Admin and Viewer', adminViewer, 'viewing', false],
    ['every role', everyRole, 'viewing', true],
  ])('opens models for %s in /%s', async (_who, me, space, models) => {
    await openModels(me);
    const name = screen.getByRole('link', { name: 'Bakery landscape' });
    expect(name.getAttribute('href')).toBe(`/${space}/models/${bakerySummary.id}`);
    expect(
      screen
        .getByRole('link', { name: 'Open Bakery landscape in the explorer' })
        .getAttribute('href'),
    ).toBe(`/${space}/models/${bakerySummary.id}`);

    const result = await importFile();
    const at = `/${space}/models/${importedSummary.id}`;
    const hrefOf = (link: string) =>
      within(result).getByRole('link', { name: link }).getAttribute('href');
    expect(hrefOf('Open in explorer')).toBe(at);
    expect(hrefOf('Open')).toBe(`${at}/elements/n-4`);
    for (const section of result.querySelectorAll('details')) section.open = true;
    expect(hrefOf('Rate calculation')).toBe(`${at}/elements/fn-9`);

    const created = await createModel();
    const open = within(created).queryByRole('link', { name: 'Open in Modelling' });
    expect(open?.getAttribute('href')).toBe(
      models ? `/modelling/models/${importedSummary.id}` : undefined,
    );
    expect(created.textContent).toContain(
      models ? 'Open it in Modelling to add its first element.' : 'Someone with the Modeller role',
    );
  });
});

describe('the account menu and the help pages', () => {
  it.each([
    [['Viewer'], ['Viewing']],
    [['Modeller'], ['Modelling']],
    [['Admin'], ['Admin']],
    [
      ['Admin', 'Modeller'],
      ['Modelling', 'Admin'],
    ],
    [[], []],
  ] as [Role[], string[]][])('show %j No access for the other spaces', async (roles, allowed) => {
    stubApi(userWith(...roles));
    renderAt('/help');
    await screen.findByRole('heading', { level: 1, name: 'Help' });
    fireEvent.click(screen.getByRole('button', { name: /account menu$/ }));
    for (const selector of ['.access li', '.help-cards li']) {
      const open = [...document.querySelectorAll(selector)].filter(
        (item) => !item.textContent.includes('No access'),
      );
      expect(
        open.map((item) =>
          ['Viewing', 'Modelling', 'Admin'].find((label) => item.textContent.startsWith(label)),
        ),
        selector,
      ).toEqual(allowed);
    }
    await expectNoSeriousAxeViolations();
  });

  it('say which space each role opens', async () => {
    stubApi(modeller);
    renderAt('/help');
    const table = await screen.findByRole('table', { name: 'Roles' });
    const rows = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((row) =>
        within(row)
          .getAllByRole('cell')
          .slice(0, 2)
          .map((cell) => cell.textContent),
      );
    expect(rows).toEqual([
      ['Viewer', 'Viewing'],
      ['Modeller', 'Modelling'],
      ['Admin', 'Admin'],
    ]);
    expect(document.body.textContent).toContain('Each role opens one space');
    expect(document.body.textContent).not.toContain('or higher');
  });
});

describe('the skip link without access to the space', () => {
  it.each(['/viewing', '/viewing/models/x/views/y'])(
    'goes to the page content on %s',
    async (path) => {
      stubApi(modeller);
      renderAt(path);
      await screen.findByRole('heading', { name: "You don't have access to Viewing" });
      fireEvent.click(screen.getByRole('link', { name: 'Skip to content' }));
      expect(document.activeElement).toBe(screen.getByRole('main'));
    },
  );
});
