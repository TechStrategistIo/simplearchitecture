# Sign-in and roles

For hosts, and whoever manages your organisation's sign-in provider: how to set up sign-in and the three roles.

## How it works

SimpleArchitecture signs people in one of two ways, chosen in the settings:

- **With local users** (the default). The app keeps the users, their roles and their passwords, and Admins manage them under **Admin → Users**. See [Sign-in without a provider](#sign-in-without-a-provider).
- **With your OpenID Connect provider**, once its `OIDC_*` settings are there. The app then keeps no users or passwords of its own. Who may do what comes from one claim in the ID token, which holds each person's roles or groups.

As soon as one `OIDC_*` setting has a value, the app uses the provider, and doesn't start until the settings are complete: its log names what is missing. `OIDC_ENABLED` decides instead when it is set: `true` for the provider, `false` for local users.

The rest of this page, up to that section, is about the provider.

Any provider works that publishes its discovery metadata over https and can send roles or groups in the ID token, such as Microsoft Entra ID, Okta or Auth0. A provider that can't, such as Google's own sign-in, isn't supported, because the app keeps no roles of its own.

## The roles

| Role     | Can                                                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Viewer   | Read every model and view (Viewing)                                                                                                           |
| Modeller | Also change elements, relationships and views (Modelling)                                                                                     |
| Admin    | Also import, export and delete models, define properties, set the branding, see the database status and disconnect anyone's AI agents (Admin) |

Each role includes the ones above it. A person without any of the three values gets no access.

Roles are read when a person signs in. If you remove a role at the provider, it takes effect at their next sign-in: at most 8 hours later, or 30 minutes after they stop using the app. For AI agents a person connected, the app reads the roles from the provider again about every 5 minutes while the agent is used, and ends the connection when the person no longer has a role (see [Connect an AI agent](connect-an-ai-agent.md#how-long-it-lasts)).

## Register the app at your provider

1. **Register a web application** with the authorization code flow, and the redirect address `https://<APP_DOMAIN>/auth/callback`.
2. **`OIDC_ISSUER`:** the `issuer` value from the provider's `/.well-known/openid-configuration`, copied exactly, with or without its trailing slash. If the provider names itself differently, sign-in is refused, with a line in the log. So an address that serves many organisations, such as Entra ID's `/common`, can't be used: it would let in other organisations.
3. **`OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`:** from the registration. The app sends the secret the way the provider says it accepts.
4. **`OIDC_ROLES_CLAIM`:** the name of the claim in the **ID token** that holds the roles or groups, such as `roles` or `groups`. It must be one top-level claim, holding a list or a single text. A nested claim such as `realm_access.roles` isn't supported; a name that is an address (`https://example.com/roles`) is fine. The app asks only for the scopes `openid profile email` (and `offline_access` when someone connects an AI agent), so the provider must include the claim with those, also in the ID token it returns for a refresh token.
5. **`OIDC_ROLE_ADMIN`, `OIDC_ROLE_MODELLER`, `OIDC_ROLE_VIEWER`:** the exact values in that claim that give each role, case included. They may contain spaces.
6. **Refresh tokens for AI agents:** the registration must allow the `offline_access` scope and give refresh tokens, so the app can check the roles of a person's AI agents again. In Microsoft Entra ID it is allowed by default. Without it, connecting an agent fails, with the line "the sign-in provider gave no refresh token (allow offline_access)" in the log. The provider must also return an ID token, with the roles claim, when the app uses a refresh token (Entra ID does when `openid` is among the scopes). Without one, the app can't check the roles: the log says "returned no ID token for a refresh token (configuration)", and after an hour the agents' calls are refused until it is fixed.

Put the values in the host's settings: see [Hosting the image](hosting.md#settings). For Microsoft Entra ID, the steps are in [Azure examples](azure.md#microsoft-entra-id).

**Warning:** if the claim holds group names, use groups that ordinary users can't create, join or rename. Anyone who can make a group with the name in `OIDC_ROLE_ADMIN` becomes an Admin of this app. Prefer the provider's roles, or fixed group ids, where it has them.

## Sign-out

Sign-out ends the person's session in the app, then sends the browser to the provider's sign-out address, if it has one. Without one, the browser returns to the app's home page and the person stays signed in at the provider. Some providers show their own message instead of signing out; the session in the app has ended either way.

## Sign-in without a provider

For a team that doesn't use an OpenID Connect provider: the app keeps its own users.

1. **Leave the `OIDC_*` settings out.** To keep them but not use them, set `OIDC_ENABLED` to `false`: they are then not read.
2. **Set `INITIAL_ADMIN_PASSWORD`** to a first password for the first Admin: 12 to 200 characters. On its first start, when there are no users yet, the app creates one Admin with this password. Without it, the app doesn't start and its log says why.
3. **Open the app** and enter that password. Nobody has signed in yet, so the page asks for nothing else. The app then asks for your full name, your email address and a new password, which only you know. From then on, you sign in with your email address.
4. **Remove `INITIAL_ADMIN_PASSWORD`** from the settings. Once there are users, it isn't read again; the log says so at each start until it is removed.
5. **Add the team** under **Admin → Users** (see [The Admin space](admin.md#users)), each with their full name, email address and one or more roles. The app makes a random first password for each person and shows it to you once. Give it to them in person or by phone. They choose their own at their first sign-in.

`LOCAL_ADMIN_PASSWORD`, the name of this setting before 0.81.0, still works. `INITIAL_ADMIN_PASSWORD` is used when both are set.

Before 0.81.0, people signed in with a user name. Those user names still work, next to the person's email address, until someone without an address gives one.

How it is kept safe:

- Passwords are at least 12 characters. A few words together make a good one; there are no other rules.
- First passwords for new users, and after a reset, are random. The app shows each one once, to the Admin who asked for it.
- Only a scrypt hash of each password is stored, never the password itself. Passwords never appear in the logs.
- After 5 wrong passwords in a row, the account is locked for 15 minutes. A sign-in that fails says the same whether the email address is unknown, the password is wrong or the account is locked, so it gives nothing away. Each network address can try at most 10 times a minute.
- A change of roles, a disabled account, a removed user or a new first password signs that person out at once. Their AI agents stop within about 5 minutes.
- There is always at least one enabled Admin: the last one can't lose the role, be disabled or be removed.
- People sign in on the app's own page, over https. Use a strong, unique `INITIAL_ADMIN_PASSWORD`, and do the first sign-in soon after the first start.

**If no Admin can sign in** (every Admin has forgotten their password), another Admin can't help. Ask whoever manages the database to remove every row from the `local_users` table, then start the app with `INITIAL_ADMIN_PASSWORD` set: it creates the first Admin again, and you add the team again. Models, views and the audit trail are kept.

**Switching later.** Going from local users to a provider, or back, is a change of settings only and keeps every model. People get new ids with the other sign-in, so the audit trail shows them as new users. The local users stay in the database, unused, until you switch back.

## Moving to another provider

The app knows each person by the `oid` claim if the provider sends one, otherwise by `sub`. If you move an existing installation to another provider, its people get new ids, so the audit trail shows them as new users.
