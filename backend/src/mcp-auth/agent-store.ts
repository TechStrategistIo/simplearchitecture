import { randomUUID } from 'node:crypto';
import { roles as knownRoles, type Role } from '@simplearchitecture/shared';
import type { Db } from '../db/db.js';

/**
 * The autonomous agents table (migration 025), and nothing else: the rules are in
 * agent-service.ts. Every query is parameterised.
 */

/** As Microsoft Graph last showed the agent. */
export type AgentState = 'enabled' | 'disabled' | 'deleted';

export interface StoredAgent {
  id: string;
  issuer: string;
  objectId: string;
  appId: string;
  displayName: string;
  /** As last read: Viewer and Modeller only. */
  roles: Role[];
  state: AgentState;
  firstUsedAt: number;
  lastUsedAt: number;
  checkedAt: number;
  /** Null: not blocked. */
  blockedAt: number | null;
  blockedBy: { id: string; name: string } | null;
}

/** What a check at Graph found, to store. */
export interface AgentCheck {
  appId: string;
  displayName: string;
  roles: readonly Role[];
  state: AgentState;
}

/** The audit actions of the agent table. */
export const agentActions = {
  firstCall: 'mcp-agent-first-call',
  blocked: 'mcp-agent-blocked',
  unblocked: 'mcp-agent-unblocked',
} as const;

interface AgentRow {
  id: string;
  issuer: string;
  object_id: string;
  app_id: string;
  display_name: string;
  roles: unknown;
  state: string;
  first_used_at: Date;
  last_used_at: Date;
  checked_at: Date;
  blocked_at: Date | null;
  blocked_by_id: string | null;
  blocked_by_name: string | null;
}

const columns = `id, issuer, object_id, app_id, display_name, roles, state, first_used_at,
  last_used_at, checked_at, blocked_at, blocked_by_id, blocked_by_name`;

function stateOf(value: string): AgentState {
  return value === 'enabled' || value === 'disabled' ? value : 'deleted';
}

function agentOf(row: AgentRow): StoredAgent {
  return {
    id: row.id,
    issuer: row.issuer,
    objectId: row.object_id,
    appId: row.app_id,
    displayName: row.display_name,
    // Known roles only; Admin is never given to an agent.
    roles: Array.isArray(row.roles)
      ? knownRoles.filter((role) => role !== 'Admin' && (row.roles as unknown[]).includes(role))
      : [],
    state: stateOf(row.state),
    firstUsedAt: row.first_used_at.getTime(),
    lastUsedAt: row.last_used_at.getTime(),
    checkedAt: row.checked_at.getTime(),
    blockedAt: row.blocked_at?.getTime() ?? null,
    blockedBy:
      row.blocked_by_id === null
        ? null
        : { id: row.blocked_by_id, name: row.blocked_by_name ?? '' },
  };
}

export class AgentStore {
  constructor(private readonly db: Db) {}

  async find(issuer: string, objectId: string): Promise<StoredAgent | undefined> {
    const [row] = await this.db.query<AgentRow>(
      `select ${columns} from mcp_agents where issuer = $1 and object_id = $2`,
      [issuer, objectId],
    );
    return row === undefined ? undefined : agentOf(row);
  }

  /** "Last used", to the minute: not a write on every call. */
  async touch(agent: StoredAgent, at: number): Promise<void> {
    if (agent.lastUsedAt > at - 60_000) return;
    await this.db.query('update mcp_agents set last_used_at = $2 where id = $1', [
      agent.id,
      new Date(at),
    ]);
  }

  /**
   * Stores what a check at Graph found, and that the agent was used now. A new agent is added,
   * with the audit row of its first call in the same transaction. Never changes whether it is
   * blocked: the agent as stored is returned, so a block made meanwhile counts.
   */
  async saveCheck(
    issuer: string,
    objectId: string,
    check: AgentCheck,
    at: number,
  ): Promise<{ agent: StoredAgent; created: boolean }> {
    return this.db.transaction(async (tx) => {
      const when = new Date(at);
      const params = [
        issuer,
        objectId,
        check.appId,
        check.displayName,
        JSON.stringify(check.roles),
        check.state,
        when,
      ];
      const [inserted] = await tx.query<AgentRow>(
        `insert into mcp_agents (id, issuer, object_id, app_id, display_name, roles, state,
           first_used_at, last_used_at, checked_at)
         values ($8, $1, $2, $3, $4, $5::text::jsonb, $6, $7, $7, $7)
         on conflict (issuer, object_id) do nothing
         returning ${columns}`,
        [...params, randomUUID()],
      );
      if (inserted !== undefined) {
        const agent = agentOf(inserted);
        await tx.query(
          `insert into audit (action, user_id, user_name, details)
           values ($1, $2, $3, $4::text::jsonb)`,
          [
            agentActions.firstCall,
            agentActor(objectId),
            agentDisplayName(agent.displayName),
            JSON.stringify({ agentId: agent.id, appId: agent.appId, roles: agent.roles }),
          ],
        );
        return { agent, created: true };
      }
      const [updated] = await tx.query<AgentRow>(
        `update mcp_agents set app_id = $3, display_name = $4, roles = $5::text::jsonb,
           state = $6, checked_at = $7, last_used_at = greatest(last_used_at, $7)
         where issuer = $1 and object_id = $2
         returning ${columns}`,
        params,
      );
      if (updated === undefined) throw new Error('agent row vanished while it was saved');
      return { agent: agentOf(updated), created: false };
    });
  }

  /** Every agent, most recently used first (Admin → Connected apps). */
  async list(): Promise<StoredAgent[]> {
    const rows = await this.db.query<AgentRow>(
      `select ${columns} from mcp_agents order by last_used_at desc, id`,
    );
    return rows.map(agentOf);
  }

  /**
   * An Admin blocks or unblocks an agent, with the audit row in the same transaction (who, the
   * action and the agent's ids). The agent as it is now, and whether this changed it; undefined
   * when there is no such agent.
   */
  async setBlocked(
    id: string,
    blocked: boolean,
    admin: { id: string; name: string },
    at: number,
  ): Promise<{ agent: StoredAgent; changed: boolean } | undefined> {
    return this.db.transaction(async (tx) => {
      const [row] = blocked
        ? await tx.query<AgentRow>(
            `update mcp_agents set blocked_at = $2, blocked_by_id = $3, blocked_by_name = $4
             where id = $1 and blocked_at is null returning ${columns}`,
            [id, new Date(at), admin.id, admin.name],
          )
        : await tx.query<AgentRow>(
            `update mcp_agents set blocked_at = null, blocked_by_id = null, blocked_by_name = null
             where id = $1 and blocked_at is not null returning ${columns}`,
            [id],
          );
      if (row === undefined) {
        const [current] = await tx.query<AgentRow>(
          `select ${columns} from mcp_agents where id = $1`,
          [id],
        );
        return current === undefined ? undefined : { agent: agentOf(current), changed: false };
      }
      const agent = agentOf(row);
      await tx.query(
        `insert into audit (action, user_id, user_name, details)
         values ($1, $2, $3, $4::text::jsonb)`,
        [
          blocked ? agentActions.blocked : agentActions.unblocked,
          admin.id,
          admin.name,
          JSON.stringify({ agentId: agent.id, objectId: agent.objectId, appId: agent.appId }),
        ],
      );
      return { agent, changed: true };
    });
  }

  /**
   * Removes the agents that aren't blocked and haven't called since `unusedSince`. A blocked one
   * stays, so it stays blocked. How many were removed.
   */
  async sweep(unusedSince: number): Promise<number> {
    const rows = await this.db.query<{ id: string }>(
      'delete from mcp_agents where blocked_at is null and last_used_at <= $1 returning id',
      [new Date(unusedSince)],
    );
    return rows.length;
  }
}

/** The actor id of an agent's changes and audit rows: never the same as a person's id. */
export function agentActor(objectId: string): string {
  return `agent:${objectId}`;
}

/** The actor name of an agent's changes: its display name, marked as an agent. */
export function agentDisplayName(displayName: string): string {
  return `${displayName === '' ? 'Unnamed agent' : displayName} (agent)`;
}
