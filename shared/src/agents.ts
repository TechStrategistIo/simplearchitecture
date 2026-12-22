import type { Role } from './auth.js';

/**
 * AI agents (MCP clients) that a user connects, as the consent page and the Connected apps page
 * see them. An agent's name is what it says about itself when it registers: show it as text only.
 * Times are ISO 8601, UTC.
 */

/** Response body of `GET /api/agents/requests/:id`: an agent asking to connect. */
export interface AgentRequest {
  /** The name the agent gave, or null when it gave none. */
  clientName: string | null;
  /** The host the browser goes back to (with the port when it isn't the default). */
  redirectHost: string;
  /** The browser goes back to an app on this computer (a loopback address). */
  loopback: boolean;
}

/** Body of `POST /api/agents/requests/:id`: the user's decision. */
export interface AgentDecision {
  allow: boolean;
}

/** Response body of `POST /api/agents/requests/:id`: where the browser goes next. */
export interface AgentDecisionResult {
  location: string;
}

/** One connection on the Connected apps page. Each Allow is its own connection. */
export interface ConnectedApp {
  id: string;
  clientName: string | null;
  redirectHost: string;
  loopback: boolean;
  connectedAt: string;
  /** Null when it hasn't been used yet. */
  lastUsedAt: string | null;
  /** When the user's roles were last read from the sign-in provider. Null: an older connection. */
  rolesCheckedAt: string | null;
  /** When it ends unless the agent uses it before (each use moves it). Null: an older connection. */
  idleEndsAt: string | null;
  /** The fixed end of an older connection (made before the roles were checked again), or null. */
  expiresAt: string | null;
}

/** Response body of `GET /api/agents`: the user's own connections, newest first. */
export interface ConnectedAppList {
  apps: ConnectedApp[];
}

/** One connection on Admin → Connected apps: whose it is, by the display name at sign-in. */
export interface AdminConnectedApp extends ConnectedApp {
  userId: string;
  userName: string;
}

/** Response body of `GET /api/admin/agents`: every user's connections, newest first. */
export interface AdminConnectedAppList {
  apps: AdminConnectedApp[];
}

/** Response body of the Admin's "disconnect all" calls: how many connections ended. */
export interface AdminDisconnectResult {
  disconnected: number;
}

/** An autonomous agent's state in Entra ID, as last read from Microsoft Graph. */
export type AutonomousAgentState = 'enabled' | 'disabled' | 'deleted';

/**
 * An autonomous agent on Admin → Connected apps: one that calls the MCP endpoint without a person
 * signing in (a Microsoft Entra Agent ID, or another service principal with client credentials).
 * Its name comes from Entra ID: show it as text only.
 */
export interface AutonomousAgent {
  id: string;
  /** The display name in Entra ID (may be empty). */
  displayName: string;
  /** The object id of its service principal (agent identity) in Entra ID. */
  objectId: string;
  /** Its application (client) id. */
  appId: string;
  /** As last read from its app role assignments: Viewer and Modeller only. */
  roles: Role[];
  state: AutonomousAgentState;
  firstUsedAt: string;
  lastUsedAt: string;
  /** When its roles and state were last read from Entra ID. */
  checkedAt: string;
  /** When an Admin blocked it, or null. */
  blockedAt: string | null;
  /** The display name of the Admin who blocked it, or null. */
  blockedByName: string | null;
}

/** Response body of `GET /api/admin/autonomous-agents`. */
export interface AutonomousAgentList {
  /** Whether autonomous agents are accepted (people sign in with Entra ID). */
  enabled: boolean;
  /** Most recently used first. */
  agents: AutonomousAgent[];
}

/** Body of `POST /api/admin/autonomous-agents/:id`: block or unblock it. */
export interface AutonomousAgentBlock {
  blocked: boolean;
}
