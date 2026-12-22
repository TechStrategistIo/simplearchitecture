-- 025: autonomous AI agents. An agent that runs without a person signing in (a Microsoft Entra
-- Agent ID, or another service principal using client credentials) calls the MCP endpoint with an
-- access token Entra ID issued to it for the app. Its existence, whether it is enabled and its app
-- roles are read from Microsoft Graph when it first calls, and again when the last check is more
-- than a minute old. Each agent the app has seen is kept here, so an Admin can see it and block it.

create table mcp_agents (
  id uuid primary key,
  -- The token's issuer (the sign-in provider's) and the agent's object id there (`oid`).
  issuer text not null,
  object_id text not null,
  -- The agent's application (client) id (`azp`), and its display name, as last read from Graph.
  app_id text not null,
  display_name text not null,
  -- The roles its app role assignments give, as last read (Admin counts as Modeller).
  roles jsonb not null check (jsonb_typeof(roles) = 'array'),
  -- As last read from Graph: enabled, disabled, or deleted.
  state text not null check (state in ('enabled', 'disabled', 'deleted')),
  first_used_at timestamptz not null,
  last_used_at timestamptz not null,
  -- When the roles and state were last read from Graph.
  checked_at timestamptz not null,
  -- Blocked by an Admin: its calls are refused at once. Null: not blocked.
  blocked_at timestamptz,
  blocked_by_id text,
  blocked_by_name text,
  unique (issuer, object_id)
);

create index mcp_agents_last_used_at on mcp_agents (last_used_at);
