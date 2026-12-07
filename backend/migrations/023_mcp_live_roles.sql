-- 023: an AI agent's connection follows the user's access at the sign-in provider. When the user
-- allows an agent, the app gets a refresh token from the provider for that connection and keeps it
-- encrypted (AES-256-GCM, with a key from SESSION_SECRET, bound to the connection's id). With it,
-- the user's roles are read again from the provider every few minutes while the agent is used, and
-- the connection ends when the user no longer has a role. Instead of a fixed end 7 days after
-- sign-in, a new connection ends when it is unused for 30 days. Connections made before this keep
-- their fixed end and are never checked again (they have no provider token).

alter table mcp_connections
  -- The provider's refresh token, encrypted. Null on connections made before this migration.
  add column idp_refresh_sealed text,
  -- When the roles were last read from the provider. Null on connections made before this.
  add column roles_checked_at timestamptz,
  -- A check of the roles in progress (by any instance of the app) holds it until this time, so
  -- the provider's refresh token is used by one check at a time.
  add column role_check_until timestamptz,
  -- The connection ends at this time unless it is used (refreshed) before. Moves on each refresh.
  add column idle_expires_at timestamptz,
  -- A new connection has no fixed end; an older one has no idle end. One of the two is set.
  alter column expires_at drop not null,
  add constraint mcp_connections_has_end check (expires_at is not null or idle_expires_at is not null);

create index mcp_connections_idle_expires_at on mcp_connections (idle_expires_at);

-- The provider's refresh token travels from the user's consent to the connection inside the code,
-- encrypted the same way and bound to the code. Null on codes made before this migration.
alter table mcp_codes add column idp_refresh_sealed text;
