# Sign-in and roles

For hosts, and whoever manages your organisation's sign-in provider: how to set up sign-in and the three roles.

## How it works

SimpleArchitecture signs people in one of two ways, never both at once:

- **With local users** (the default). The app keeps the users, their roles and their passwords, and Admins manage them under **Admin → Users & SSO**. See [Sign-in without a provider](#sign-in-without-a-provider).
- **With your OpenID Connect provider** (single sign-on, SSO). Who may do what comes from one claim in the ID token, which holds each person's roles or groups. Local users can't sign in then.

There are two places to set the provider up:

- **In the app**, under **Admin → Users & SSO**: an Admin fills in the provider's details and turns SSO on. Nothing changes on the host. See [Turn SSO on in the app](#turn-sso-on-in-the-app).
- **In the host's settings**, with `OIDC_*` settings. These come first: while they are there, the page shows them and nothing can be changed in the app. As soon as one has a value, the app uses the provider, and doesn't start until they are complete: its log names what is missing. `OIDC_ENABLED` decides instead when it is set: `true` for the host's provider, `false` to leave the `OIDC_*` settings unread, so that the app decides.

Any provider works that publishes its discovery metadata over https and can send roles or groups in the ID token, such as Microsoft Entra ID, Okta or Auth0. A provider that can't, such as Google's own sign-in, isn't supported, because the app keeps no roles of its own.

## The roles

| Role     | Can                                                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Viewer   | Read every model and view (Viewing)                                                                                                              |
| Modeller | Read every model, and change its elements, relationships and views (Modelling)                                                                   |
| Admin    | Create, import, export and delete models, define properties, set the branding, see the database status and disconnect anyone's AI agents (Admin) |

Each role opens its own space only: Viewer opens Viewing, Modeller opens Modelling and Admin opens Admin. A person can have several roles and then has all their spaces. Someone who manages the app and also changes models needs both Admin and Modeller.

With a provider, give each person every role they need there: the claim must hold the value of each one, so an Admin who also models needs both the Admin and the Modeller value. Putting a person in several groups, or giving them several app roles, does this. A person without any of the three values gets no access.

Roles are read when a person signs in. If you remove a role at the provider, it takes effect at their next sign-in: at most 8 hours later, or 30 minutes after they stop using the app. For AI agents a person connected, the app reads the roles from the provider again about every 5 minutes while the agent is used, and ends the connection when the person no longer has a role (see [Connect an AI agent](connect-an-ai-agent.md#how-long-it-lasts)).

## Turn SSO on in the app

Register the app at the provider first: see [Register the app at your provider](#register-the-app-at-your-provider), which also says what each field needs. Then, as an Admin:

1. Open **Admin → Users & SSO** and turn the **Enabled** switch on. The provider's fields open, and the local users can't be changed while you work on SSO. Nobody is affected yet.
2. Fill in the **Issuer**, **Client ID**, **Client secret**, **Roles claim** and the value that gives each role. The **Redirect address** to register at the provider is at the top, with a **Copy** button.
3. Choose **Test**. You sign in at the provider and come back to the page. A test changes nothing for anyone: nobody is signed out, and AI agents stay connected. If the sign-in fails or doesn't give you the Admin role, the page says what went wrong, and your entries are still there.
4. Choose **Turn on**, and confirm. This is possible for 1 hour after a successful test, with exactly the settings that were tested. If you change one, or you or another Admin start another test, only that new test counts.

From then on, everyone signs in with the provider. Everyone who was signed in is signed out, including you, and AI agents must be connected again. People get new ids, so the audit trail shows them as new users.

- **Changing the settings** works the same way, with **Test** and then **Save**: the old settings stay in use until you save. A new client secret alone signs nobody out, and AI agents stay connected. Replace it before the old one expires at the provider.
- **Turning SSO off** asks for the email address and password of a local Admin, so that someone can sign in afterwards. Everyone else is signed out, and the local users work again as they were. The settings are kept for the next time. **Keep the password of one local Admin somewhere safe.**
- **The client secret** is stored in the database, encrypted with a key made from `SESSION_SECRET`. The app never shows it again. After a change of `SESSION_SECRET`, sign-in with SSO stops until an Admin who is still signed in enters the secret again, or the host uses `SSO_RECOVERY`.
- A token file instead of a client secret (`OIDC_CLIENT_AUTH=federated`) can be set in the host's settings only. See [A token file instead of a client secret](#a-token-file-instead-of-a-client-secret).

**If nobody can sign in with SSO** (the client secret expired, say, or the provider is gone), the host can go back to local users:

1. Set `SSO_RECOVERY` to `true`. If no Admin knows a local password, also set `INITIAL_ADMIN_PASSWORD` to a new first password.
2. Start the app again. SSO is off, with its settings kept. Sign in as a local Admin, or with the user name `admin` and the `INITIAL_ADMIN_PASSWORD`: that Admin then gives a full name, an email address and a new password.
3. Remove both settings and start the app again. SSO can't be turned on while `SSO_RECOVERY` is there.

## Register the app at your provider

The names below are those of the host's settings. In the app, the fields are called **Issuer**, **Client ID**, **Client secret**, **Roles claim** and **Value for** each role.

1. **Register a web application** with the authorization code flow, and the redirect address `https://<APP_DOMAIN>/auth/callback`.
2. **`OIDC_ISSUER`:** the `issuer` value from the provider's `/.well-known/openid-configuration`, copied exactly, with or without its trailing slash. If the provider names itself differently, sign-in is refused, with a line in the log. So an address that serves many organisations, such as Entra ID's `/common`, can't be used: it would let in other organisations.
3. **`OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`:** from the registration. The app sends the secret the way the provider says it accepts.
4. **`OIDC_ROLES_CLAIM`:** the name of the claim in the **ID token** that holds the roles or groups, such as `roles` or `groups`. It must be one top-level claim, holding a list or a single text. A nested claim such as `realm_access.roles` isn't supported; a name that is an address (`https://example.com/roles`) is fine. The app asks only for the scopes `openid profile email` (and `offline_access` when someone connects an AI agent), so the provider must include the claim with those, also in the ID token it returns for a refresh token.
5. **`OIDC_ROLE_ADMIN`, `OIDC_ROLE_MODELLER`, `OIDC_ROLE_VIEWER`:** the exact values in that claim that give each role, case included. They may contain spaces.
6. **Refresh tokens for AI agents:** the registration must allow the `offline_access` scope and give refresh tokens, so the app can check the roles of a person's AI agents again. In Microsoft Entra ID it is allowed by default. Without it, connecting an agent fails, with the line "the sign-in provider gave no refresh token (allow offline_access)" in the log. The provider must also return an ID token, with the roles claim, when the app uses a refresh token (Entra ID does when `openid` is among the scopes). Without one, the app can't check the roles: the log says "returned no ID token for a refresh token (configuration)", and after an hour the agents' calls are refused until it is fixed.

Fill the values in under **Admin → Users & SSO**, or in the host's settings: see [Hosting the image](hosting.md#settings). For Microsoft Entra ID, the steps are in [Azure examples](azure.md#microsoft-entra-id).

**Warning:** if the claim holds group names, use groups that ordinary users can't create, join or rename. Anyone who can make a group with the name that gives Admin becomes an Admin of this app. Prefer the provider's roles, or fixed group ids, where it has them.

## A token file instead of a client secret

Where the platform gives the app a token of its own, such as a Kubernetes service account token, the app can use that to prove itself to the provider. There is then no client secret to store or renew. Set this up in the host's settings only, next to the other `OIDC_*` settings:

| Variable                     | Value                                                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `OIDC_CLIENT_AUTH`           | `federated` (unset or `secret`: the client secret, as usual)                                    |
| `OIDC_CLIENT_ASSERTION_FILE` | The path of the file that holds the token, such as `/var/run/secrets/tokens/simplearchitecture` |

`OIDC_CLIENT_SECRET` is then not read. Without `OIDC_CLIENT_ASSERTION_FILE`, the app uses the file in `AZURE_FEDERATED_TOKEN_FILE`, which Azure Workload Identity sets (see [Azure examples](azure.md#azure-kubernetes-service-with-workload-identity)). With neither, the app doesn't start, and its log names both.

**What the provider must support.** It must accept a token from another issuer, such as your Kubernetes cluster, as proof of the app's identity. Offering `private_key_jwt` is needed, but not enough: normally the client signs that token itself, with its own client ID as issuer and subject, and many providers accept only that. A platform's token names the platform as issuer and the workload as subject. Check the provider's documentation for federated credentials or workload identity federation.

For it to work:

1. At the provider, let the app's registration trust the platform's issuer, with the subject of the app's own workload only (on Kubernetes, `system:serviceaccount:<namespace>:<service account>`).
2. Give the token the audience the provider expects. On Kubernetes, mount a projected service account token with that `audience`.
3. Make the file readable for the user the app runs as, and for nothing else.

The app reads the file again for every request to the provider, so a token the platform replaces is used without a restart. The token is never logged or sent to the browser.

## Sign-out

Sign-out ends the person's session in the app, then sends the browser to the provider's sign-out address, if it has one. Without one, the browser returns to the app's home page and the person stays signed in at the provider. Some providers show their own message instead of signing out; the session in the app has ended either way.

## Sign-in without a provider

For a team that doesn't use an OpenID Connect provider: the app keeps its own users.

1. **Leave the `OIDC_*` settings out.** To keep them but not use them, set `OIDC_ENABLED` to `false`: they are then not read.
2. **Set `INITIAL_ADMIN_PASSWORD`** to a first password for the first Admin: 12 to 200 characters. On its first start, when there are no users yet, the app creates one Admin with this password, who has the Admin and Viewer roles. Without it, the app doesn't start and its log says why.
3. **Open the app** and enter that password. Nobody has signed in yet, so the page asks for nothing else. The app then asks for your full name, your email address and a new password, which only you know. From then on, you sign in with your email address.
4. **Remove `INITIAL_ADMIN_PASSWORD`** from the settings. Once there are users, it isn't read again; the log says so at each start until it is removed.
5. **Add the team** under **Admin → Users & SSO** (see [The Admin space](admin.md#users)), each with their full name, email address and one or more roles. Viewer is ticked to start with; each role opens its own space only, so tick every role the person needs. To change models yourself, give yourself the Modeller role too: you then sign in again. The app makes a random first password for each person and shows it to you once. Give it to them in person or by phone. They choose their own at their first sign-in.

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

**If no Admin can sign in** (every Admin has forgotten their password), set `SSO_RECOVERY` to `true` and `INITIAL_ADMIN_PASSWORD` to a new first password, and start the app again. Sign in with the user name `admin` and that password, give a full name, an email address and a new password, then remove both settings. This Admin has the Admin and Viewer roles. The other users stay as they are.

**Switching later.** Going from local users to a provider, or back, keeps every model. People get new ids with the other sign-in, so the audit trail shows them as new users. The local users stay in the database, unused, until you switch back.

## Moving to another provider

The app knows each person by the `oid` claim if the provider sends one, otherwise by `sub`. If you move an existing installation to another provider, its people get new ids, so the audit trail shows them as new users.
