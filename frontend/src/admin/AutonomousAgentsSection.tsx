import type { AutonomousAgent } from '@simplearchitecture/shared';
import { useEffect, useState } from 'react';
import { listAutonomousAgents, setAutonomousAgentBlocked } from '../api';
import { dateFormat } from '../agents/ConnectedAppsPage';
import { Icon } from '../icons';

/**
 * Admin → Connected apps, "Autonomous agents": the agents that call the MCP endpoint with their
 * own identity in Microsoft Entra ID (an Entra Agent ID, or a service principal with client
 * credentials), without a person signing in. Block stops one at once, with no confirmation (the
 * safe direction); Unblock lets it call again. Shown only where the app accepts them (people sign
 * in with Entra ID), or when some are still listed.
 */

type Load =
  | { status: 'loading' }
  | { status: 'ready'; enabled: boolean; agents: AutonomousAgent[] }
  | { status: 'error' };

/** What the agent can do now, in a word or two. */
function agentStatus(agent: AutonomousAgent): string {
  if (agent.blockedAt !== null) return 'Blocked';
  if (agent.state === 'disabled') return 'Disabled in Entra ID';
  if (agent.state === 'deleted') return 'Deleted in Entra ID';
  return agent.roles.length === 0 ? 'No role' : 'Active';
}

function rolesText(agent: AutonomousAgent): string {
  return agent.roles.length === 0 ? 'No role' : `Roles: ${agent.roles.join(', ')}`;
}

export function AutonomousAgentsSection({ onStatus }: { onStatus: (message: string) => void }) {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    listAutonomousAgents(controller.signal)
      .then((list) => {
        setLoad({ status: 'ready', ...list });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoad({ status: 'error' });
      });
    return () => {
      controller.abort();
    };
  }, []);

  if (load.status === 'loading') return null;
  if (load.status === 'error') {
    return (
      <p className="alert" role="alert">
        Couldn&apos;t load the autonomous agents. Reload the page to try again.
      </p>
    );
  }
  const { enabled, agents } = load;
  if (!enabled && agents.length === 0) return null;

  const toggle = (agent: AutonomousAgent) => {
    const block = agent.blockedAt === null;
    setBusy(agent.id);
    setRowError(null);
    setAutonomousAgentBlocked(agent.id, block)
      .then((updated) => {
        setLoad({
          status: 'ready',
          enabled,
          agents: agents.map((other) => (other.id === updated.id ? updated : other)),
        });
        const name = updated.displayName === '' ? 'The agent' : updated.displayName;
        onStatus(block ? `${name} is blocked.` : `${name} is unblocked.`);
      })
      .catch(() => {
        setRowError(agent.id);
      })
      .finally(() => {
        setBusy(null);
      });
  };

  return (
    <section className="table-card apps-user" aria-labelledby="autonomous-agents">
      <div className="apps-user-head">
        <h2 id="autonomous-agents">Autonomous agents</h2>
      </div>
      <p className="apps-note">
        Agents with their own identity in Microsoft Entra ID, which call without a person signing
        in. Their roles are read from Entra ID at least every minute. Blocking one stops it at once.
      </p>
      {agents.length === 0 ? (
        <p className="apps-note">No autonomous agent has called yet.</p>
      ) : (
        <ul className="apps-list">
          {agents.map((agent) => {
            const blocked = agent.blockedAt !== null;
            const nameId = `agent-${agent.id}`;
            const statusId = `agent-status-${agent.id}`;
            return (
              <li key={agent.id} className="app-row">
                <div className="app-text">
                  <h3 id={nameId} className="app-name">
                    {agent.displayName === '' ? 'No name given' : <bdi>{agent.displayName}</bdi>}
                  </h3>
                  <p id={statusId}>
                    <span>{agentStatus(agent)}</span>
                    <span aria-hidden="true"> · </span>
                    <span>{rolesText(agent)}</span>
                  </p>
                  <p>
                    <span>First call {dateFormat.format(new Date(agent.firstUsedAt))}</span>
                    <span aria-hidden="true"> · </span>
                    <span>Last call {dateFormat.format(new Date(agent.lastUsedAt))}</span>
                  </p>
                  <p>Last checked in Entra ID {dateFormat.format(new Date(agent.checkedAt))}</p>
                  <p>
                    App id <span className="host">{agent.appId}</span>
                  </p>
                  {agent.blockedAt !== null && (
                    <p>
                      Blocked {dateFormat.format(new Date(agent.blockedAt))}
                      {agent.blockedByName !== null && (
                        <>
                          {' by '}
                          <bdi>{agent.blockedByName}</bdi>
                        </>
                      )}
                    </p>
                  )}
                  {rowError === agent.id && (
                    <p className="alert" role="alert">
                      {blocked ? "Couldn't unblock. Try again." : "Couldn't block. Try again."}
                    </p>
                  )}
                </div>
                <button
                  className="btn"
                  type="button"
                  aria-describedby={`${nameId} ${statusId}`}
                  disabled={busy === agent.id}
                  onClick={() => {
                    toggle(agent);
                  }}
                >
                  <Icon name={blocked ? 'check' : 'lock'} size="sm" />
                  {busy === agent.id
                    ? blocked
                      ? 'Unblocking…'
                      : 'Blocking…'
                    : blocked
                      ? 'Unblock'
                      : 'Block'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
