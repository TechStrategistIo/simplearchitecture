-- Sign-in with an OpenID Connect provider (SSO), set up by an Admin in the app. One row, made by
-- the first change. `settings` holds the issuer, the client id, the roles claim and the values that
-- give each role; the client secret is encrypted with a key from SESSION_SECRET. A draft is what an
-- Admin is trying out: it takes the place of the settings only after a sign-in with it worked.
create table sso_settings (
  id smallint primary key default 1 check (id = 1),
  enabled boolean not null default false,
  revision integer not null default 0,
  settings jsonb check (jsonb_typeof(settings) = 'object'),
  client_secret text,
  draft_id uuid,
  draft jsonb check (jsonb_typeof(draft) = 'object'),
  draft_secret text,
  updated_at timestamptz not null default now(),
  constraint sso_settings_enabled_is_complete
    check (not enabled or (settings is not null and client_secret is not null)),
  constraint sso_settings_draft_is_complete
    check (draft_id is null or (draft is not null and draft_secret is not null))
);
