import type { AutonomousAgent, AutonomousAgentList } from '@simplearchitecture/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  admin,
  apiError,
  expectNoSeriousAxeViolations,
  renderAt,
  requests,
  stubApi,
  type Handler,
} from './helpers';

/** Admin → Connected apps, Autonomous agents. Made-up data only. */

const potting: AutonomousAgent = {
  id: '44444444-4444-4444-8444-444444444441',
  displayName: 'Made-up Potting Agent',
  objectId: 'd3d3d3d3-0000-4000-8000-000000000001',
  appId: 'e4e4e4e4-0000-4000-8000-000000000001',
  roles: ['Viewer'],
  state: 'enabled',
  firstUsedAt: '2026-12-01T09:00:00.000Z',
  lastUsedAt: '2026-12-02T10:30:00.000Z',
  checkedAt: '2026-12-02T10:30:00.000Z',
  blockedAt: null,
  blockedByName: null,
};

const watering: AutonomousAgent = {
  ...potting,
  id: '44444444-4444-4444-8444-444444444442',
  displayName: 'Made-up Watering Agent',
  roles: [],
  state: 'disabled',
};

function agentsApi(
  list: AutonomousAgentList | (() => Response),
  onBlock: (id: string, blocked: boolean) => Response = (id, blocked) => {
    const agent = (typeof list === 'function' ? [] : list.agents).find((each) => each.id === id);
    return Response.json({
      ...agent,
      blockedAt: blocked ? '2026-12-03T08:00:00.000Z' : null,
      blockedByName: blocked ? 'Alex Morgan' : null,
    });
  },
): Handler {
  return ({ url, method, body }) => {
    if (url === '/api/models') return Response.json({ models: [] });
    if (url === '/api/admin/models/damaged') return Response.json({ models: [] });
    if (url === '/api/branding') return Response.json({ logo: null, colours: null });
    if (url === '/api/admin/agents' && method === 'GET') return Response.json({ apps: [] });
    if (url === '/api/admin/autonomous-agents' && method === 'GET') {
      return typeof list === 'function' ? list() : Response.json(list);
    }
    if (url.startsWith('/api/admin/autonomous-agents/') && method === 'POST') {
      const { blocked } = JSON.parse(String(body)) as { blocked: boolean };
      return onBlock(url.slice('/api/admin/autonomous-agents/'.length), blocked);
    }
    return undefined;
  };
}

const section = () => screen.findByRole('region', { name: 'Autonomous agents' });

describe('Admin → Connected apps: autonomous agents', () => {
  it('lists each agent with its status and roles, and blocks one at once', async () => {
    const fetchMock = stubApi(admin, agentsApi({ enabled: true, agents: [potting, watering] }));
    renderAt('/admin/apps');
    const region = await section();
    const rows = within(region).getAllByRole('listitem');
    expect(rows.map((row) => within(row).getByRole('heading').textContent)).toEqual([
      'Made-up Potting Agent',
      'Made-up Watering Agent',
    ]);
    expect(rows[0]?.textContent).toContain('Active · Roles: Viewer');
    expect(rows[1]?.textContent).toContain('Disabled in Entra ID · No role');
    await expectNoSeriousAxeViolations();

    const block = within(rows[0] as HTMLElement).getByRole('button', { name: 'Block' });
    expect(block.getAttribute('aria-describedby')).toContain(`agent-${potting.id}`);
    fireEvent.click(block);
    await within(rows[0] as HTMLElement).findByRole('button', { name: 'Unblock' });
    expect(rows[0]?.textContent).toContain('Blocked · Roles: Viewer');
    expect(rows[0]?.textContent).toContain('by Alex Morgan');
    expect(requests(fetchMock)).toContain(`POST /api/admin/autonomous-agents/${potting.id}`);
    await screen.findByText('Made-up Potting Agent is blocked.');

    fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: 'Unblock' }));
    await within(rows[0] as HTMLElement).findByRole('button', { name: 'Block' });
    await screen.findByText('Made-up Potting Agent is unblocked.');
  });

  it('sends the change as JSON', async () => {
    const fetchMock = stubApi(admin, agentsApi({ enabled: true, agents: [potting] }));
    renderAt('/admin/apps');
    fireEvent.click(within(await section()).getByRole('button', { name: 'Block' }));
    await waitFor(() => {
      expect(requests(fetchMock)).toContain(`POST /api/admin/autonomous-agents/${potting.id}`);
    });
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(call?.[1]?.body).toBe('{"blocked":true}');
  });

  it('says when a block fails, and keeps the agent as it was', async () => {
    stubApi(
      admin,
      agentsApi({ enabled: true, agents: [potting] }, () => apiError(500, 'Made-up failure')),
    );
    renderAt('/admin/apps');
    const region = await section();
    fireEvent.click(within(region).getByRole('button', { name: 'Block' }));
    expect((await within(region).findByRole('alert')).textContent).toBe(
      "Couldn't block. Try again.",
    );
    expect(within(region).getByRole('button', { name: 'Block' })).toBeDefined();
  });

  it('says so when no agent has called yet', async () => {
    stubApi(admin, agentsApi({ enabled: true, agents: [] }));
    renderAt('/admin/apps');
    expect((await section()).textContent).toContain('No autonomous agent has called yet.');
  });

  it('is not shown where agents are not accepted and none is listed', async () => {
    const fetchMock = stubApi(admin, agentsApi({ enabled: false, agents: [] }));
    renderAt('/admin/apps');
    await screen.findByRole('heading', { name: 'No apps are connected.' });
    await waitFor(() => {
      expect(requests(fetchMock)).toContain('GET /api/admin/autonomous-agents');
    });
    expect(screen.queryByRole('region', { name: 'Autonomous agents' })).toBeNull();
  });

  it('says when the list cannot be loaded', async () => {
    stubApi(
      admin,
      agentsApi(() => apiError(500, 'Made-up failure')),
    );
    renderAt('/admin/apps');
    expect((await screen.findByRole('alert')).textContent).toContain(
      "Couldn't load the autonomous agents.",
    );
  });
});
