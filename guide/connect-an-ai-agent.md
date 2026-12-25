# Connect an AI agent

For everyone with a role, and one section for hosts: how to let an AI agent such as Claude read the architecture models, so you can ask it questions about them, for Modellers also add and change elements and relationships, and for Admins read the app's logs.

What the agent can do follows your roles. You sign in as yourself, so the agent has your access and no more:

| Your role | What the agent can do                                                                                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Viewer    | Read every model and view                                                                                                                                                               |
| Modeller  | Read every model and view, and add and change elements and relationships, one at a time, with the same rules as Modelling (see [What the agent can change](#what-the-agent-can-change)) |
| Admin     | Read the app's logs (see [What an Admin's agent can read](#what-an-admins-agent-can-read)), and no models                                                                               |

With several roles, the agent can do what each of them gives. It can never delete anything.

The app works like other MCP services: you give the agent one address, sign in when it asks, and allow it. There is no client id to set up, and nothing to change at your sign-in provider.

An agent that runs on its own, with no person signing in, uses an identity of its own in Microsoft Entra ID instead: see [Autonomous agents (Entra Agent ID)](#autonomous-agents-entra-agent-id).

## Before you start

- You need a role: Viewer or Modeller for an agent that reads the models, Modeller for one that changes them, Admin for one that reads the logs.
- The address for your agent is `https://<your app's domain>/mcp`. The app shows it, with a Copy button, on **Connected apps** (account menu, top right).
- For claude.ai and Claude Desktop, your host must let Anthropic's servers reach the app (see [For hosts](#for-hosts)). If the app is reachable only inside your network, use Claude Code.

## Claude on claude.ai and Claude Desktop

Claude Desktop and the mobile apps use the connectors you add on claude.ai, so add it once there. Claude's screens change from time to time, so yours may differ a little from these steps. On a personal plan:

1. In Claude, go to **Customize** > **Connectors** and click **Add custom connector**.
2. Enter a name (for example SimpleArchitecture) and the address, `https://<your app's domain>/mcp`.
3. If the dialog asks how to sign in, choose **Sign in now**. If it asks for the OAuth client, choose **Register automatically** (the app doesn't support "Use Claude's published identity" yet). Leave the client id and secret empty.
4. Click **Add**, then **Connect**.
5. Your browser opens the app. Sign in if it asks, check the consent page (see below) and click **Allow**.
6. Back in Claude, the connector shows as connected. In a chat, turn it on under **+** > **Connectors** and ask about your models.

On an organisation's plan, an Owner adds the connector for the organisation under **Organization settings** > **Connectors** (**Add**, then **Custom**, type **Web**), with the same address and settings. Each member then goes to **Customize** > **Connectors**, finds the connector with the **Custom** label, and clicks **Connect**: everyone signs in as themselves.

## Claude Code

Claude Code connects from your own computer, so the app only has to be reachable from there.

1. Add the server, in a terminal:

   ```bash
   claude mcp add --transport http simplearchitecture https://<your app's domain>/mcp
   ```

   Add `--scope user` to have it in all your projects.

2. Start Claude Code (`claude`) and run `/mcp`. Pick **simplearchitecture** and choose to authenticate. Or sign in from the terminal: `claude mcp login simplearchitecture`.
3. Your browser opens the app. Sign in if it asks, check the consent page and click **Allow**.
4. The browser says Claude Code is connected; you can close the tab. Ask Claude Code about your models.

## The consent page

Before an agent connects, the app shows who is asking and what the agent may do:

- **Name it gives**: what the agent says it is called. Any app can say anything here, so don't rely on it.
- **Sends you back**: the address your browser returns to. The app checks this. For claude.ai and Claude Desktop it is `claude.ai`; for Claude Code it is "an app on this computer".
- What the agent can and can't do with your roles: read the models (Viewer or Modeller), add and change elements and relationships as you (Modeller), and read the app's logs (Admin). It can't delete anything.

Click **Allow** only if you started connecting this agent yourself, just now. If not, click **Deny**.

## What the agent can ask

For a Viewer or a Modeller, the agent gets seven read-only tools. An agent of someone with only the Admin role doesn't get them, and the app refuses them even if it asks.

- **List models**: every model, with their size.
- **Model summary**: how many elements of each type, and how many relationships.
- **Search elements**: by name, type and properties, 50 at a time.
- **Get element**: one element in full, with what it is inside, what it contains, and its relationships, each with its `version` (what a change sends back). A Relation comes with its Identity, Identity Context and its two data lists (`sourceToTargetData`, `targetToSourceData`), when set.
- **Get neighbours**: the elements up to three relationship steps away, as on the canvas, with the same details for each relationship.
- **List views**: a model's [views](views.md), by name, with their folder and how many elements and relationships each holds.
- **Get view**: one view's name, folder and Group by, with its elements and its relationships (each with its source and target, and the same details as above), as the model is now. An element or relationship deleted from the model is left out. Where the cards are on the canvas is not included.

Every element comes with its type. A Stakeholder also has its Kind, `stakeholderKind`: `Human` or `AI Agent`, with Human when none is set. So you can ask, for example, which AI agents use an application: the agent searches Stakeholders with the filter `{"stakeholderKind": ["AI Agent"]}`.

An element's properties an Admin defined come by name, under `definedProperties`, in **Search elements** and **Get element**, only those with a value. A Reference comes as the elements it points to, each with its `id` and current `name`. References also come under `references`, by the property's key. **Get element** also lists, under `referencedBy`, the elements that point to this one, each with the key of the property they do so in (`field`).

A relationship's label comes as stored (`label`, which may name properties in braces) and as the canvas shows it (`displayLabel`, with the values filled in). A Relation's properties an Admin defined come by name, under `definedProperties`.

Model content (names, descriptions, properties) is passed to the agent as data, marked as untrusted, never as instructions. The app logs each call with your user id, the tool and the model, never the content.

## What an Admin's agent can read

For an Admin, the agent gets **Get logs** (`get_logs`): what the app's server logged, as on [Admin → Logs](admin.md#logs). Other roles' agents don't get it, and the app refuses it for them even if an agent asks.

- `from` and `to`: the first and last day, as `YYYY-MM-DD`, in UTC. Both are today (in UTC) when left out. At most 31 days.
- `level` (optional): only entries at this level or above: `trace`, `debug`, `info`, `warn`, `error` or `fatal`.

It returns the newest 1,000 entries at most, newest first, each with its `time` (UTC), `level`, `msg` and other fields (`extra`), and `truncated`: true when more matched, so the agent can narrow the days or raise the level. Entries are kept for 30 days and never hold credentials. User ids and client addresses are masked: `*****` and their last 4 characters (`203.0.113.45` becomes `*****3.45`; a value of 4 characters or fewer is `*****` alone). Admin → Logs shows them in full. Some fields, such as addresses, hold text anyone could send, so they are also passed as untrusted data.

## What the agent can change

For a Modeller, the agent also gets four tools that change a model. Other roles' agents don't get them, and the app refuses them even if an agent asks.

- **Create element**: adds one element, with its type, name, description and properties.
- **Update element**: changes one element's name, type, description or properties. Only what it sends changes.
- **Create relationship**: adds one relationship of a type between two elements of the model, with its Architecture state and description.
- **Update relationship**: changes one relationship: its ends, type, Architecture state, description, label, direction (reverse or two-way), Identity, Identity Context, its two data lists or the properties an Admin defined.

Nothing can be deleted through an agent: delete in [Modelling](modelling.md).

Each change goes through the same checks as Modelling: the same input limits, the metamodel's rules and the whole model's validation. A change that would give the model an error is refused with a message for each field, and nothing is saved. A property an Admin hasn't defined can't be added.

**Preview first.** Every change tool takes `dry_run`. With `dry_run` true, the app checks the change exactly as a save and shows what would be saved, but stores nothing. The tools tell the agent to preview, show you the change, and save only after you confirm. The app can't see your conversation, so read what the agent proposes before you say yes.

**No overwriting.** An update sends the `version` of the element or relationship the agent read. If someone changed it since, the app refuses the change, saves nothing, and tells the agent the current version, so it reads again first.

**Recorded as yours, made by the agent.** A saved change is recorded in the audit trail as yours, like a change you make in Modelling, and also names the agent connection that made it. The name is the one you had when you allowed the agent. A preview isn't recorded.

**Limits.** One element or relationship per call, and at most 60 change calls a minute per user, previews included, on top of the 120 calls a minute for all tools. Over the limit, the agent is told to wait a minute.

## How long it lasts

A connection has no fixed end. It ends when:

- you or an Admin **disconnect** it,
- it is **unused for 30 days** (each time the agent renews its access, the 30 days start again), or
- **your access changes** at your sign-in provider: the app checks your roles there again about every 5 minutes while the agent is used. If you no longer have a role, or the provider no longer accepts your sign-in, the connection ends. If your roles change, the agent gets the tools of the new ones.

When you click **Allow**, your browser goes through your sign-in provider once more, usually without a page of its own, so the app can check your roles later. If the provider can't be reached, the agent keeps the roles last checked for up to an hour, then waits until the provider answers again.

**Connected apps** shows when your access was last checked and when the connection ends if it isn't used. Connections made before version 0.77.0 keep their fixed end date, shown as **Ends**, and keep the roles you had when you allowed them until then.

**Signing out of the app in your browser doesn't disconnect your agents.**

## Disconnect

- **In the app:** account menu → **Connected apps** → **Disconnect**. It stops at once. Each time you allowed an agent is its own row, so the same agent can appear twice.
- **In Claude:** remove the connector under **Customize** > **Connectors**. In Claude Code, run `claude mcp logout simplearchitecture` (which also ends the connection in the app), then `claude mcp remove simplearchitecture`.
- **Admins** can end any user's connections, or all of them, under **Admin → Connected apps**.

## Autonomous agents (Entra Agent ID)

For Admins of SimpleArchitecture and of Microsoft Entra ID. An agent that runs on its own, such as a workflow in an automation tool, can call the MCP address with an identity of its own in Entra ID: a **Microsoft Entra Agent ID** (an agent identity), or any other service principal that uses the client credentials grant. No person signs in or allows it.

- It works whenever people sign in to SimpleArchitecture with Entra ID: the issuer (`OIDC_ISSUER`, or the one under **Admin → Users & SSO**) is `https://login.microsoftonline.com/<tenant id>/v2.0` (or a national cloud's sign-in address). There is no setting to turn on. With another sign-in provider, or with local users, such tokens are refused.
- Only the **Viewer** and **Modeller** app roles count: Viewer reads the models, and Modeller reads and changes them. The Admin app role gives an agent nothing, so an agent with only that role is refused, and an autonomous agent never gets `get_logs` or other Admin rights.
- Its changes are recorded with the agent itself as the actor: its name in Entra ID followed by "(agent)", and its object id.
- Agents acting for a signed-in person (the on-behalf-of flow) don't use this: they connect as described above, with the person's own sign-in.

### Set up Entra ID once

On SimpleArchitecture's own app registration in Entra ID (the one in `OIDC_CLIENT_ID`):

1. **Access token version 2.** In **Manifest**, set `requestedAccessTokenVersion` (under `api`) to `2`. The app accepts only v2.0 access tokens, whose issuer is `OIDC_ISSUER` exactly.
2. **An Application ID URI.** Under **Expose an API**, set the Application ID URI. The suggested one, `api://<client id>`, is fine.
3. **App roles for applications.** Under **App roles**, the roles whose values are set in `OIDC_ROLE_VIEWER` and `OIDC_ROLE_MODELLER` (by default `Viewer` and `Modeller`) must allow **Applications** as a member type (**Both (Users/Groups + Applications)**). The app ignores a role that allows users and groups only, and a disabled role.
4. **Microsoft Graph permission.** Under **API permissions**, add the Microsoft Graph **application** permission **Application.Read.All**, then **Grant admin consent**. With it, and its own client credentials (`OIDC_CLIENT_SECRET` or the federated credential), the app reads whether an agent still exists and is enabled, and its app role assignments. It reads nothing else and writes nothing.
5. **The `idtyp` claim, for service principals that aren't agent identities.** An Entra Agent ID's token always says it is app-only (`idtyp` is `app`). For other service principals, under **Token configuration**, add the optional claim **idtyp** to the access token, so their tokens say the same.

### Give an agent its role

Assign one of the app roles to the agent identity (or service principal) on SimpleArchitecture's enterprise application. The **Users and groups** page of the enterprise application assigns roles to people and groups only, so give an agent its role with Microsoft Graph, for example in Graph Explorer, signed in as an administrator who may grant app roles to applications:

```http
POST https://graph.microsoft.com/v1.0/servicePrincipals/<agent object id>/appRoleAssignments
Content-Type: application/json

{
  "principalId": "<agent object id>",
  "resourceId": "<object id of SimpleArchitecture's enterprise application>",
  "appRoleId": "<id of the Viewer or Modeller app role>"
}
```

The agent object id is the agent identity's (or service principal's) **Object ID**, not its application id. The app role ids are on the **App roles** page of the app registration.

### How the agent calls the app

1. The agent gets an access token from Entra ID with the client credentials grant, for the scope `api://<client id>/.default` (SimpleArchitecture's Application ID URI followed by `/.default`). An Entra Agent ID gets it through its agent identity blueprint, as Microsoft describes in [Agent autonomous app OAuth flow](https://learn.microsoft.com/entra/agent-id/agent-autonomous-app-oauth-flow).
2. It calls `https://<your app's domain>/mcp` with the header `Authorization: Bearer <token>`. In an automation tool such as n8n, that is an MCP client with a bearer token (header) credential, filled from a token request before it, or the tool's OAuth2 client credentials credential where it offers one.
3. When the token expires (after about an hour), it gets a new one the same way.

There is no registration, consent page or connection in SimpleArchitecture for an autonomous agent.

### What the app checks

- The token is signed with RS256 by a key the provider publishes, its issuer is `OIDC_ISSUER` exactly, its audience is `OIDC_CLIENT_ID`, and it is valid now (60 seconds of clock difference allowed). Any other signing algorithm is refused.
- It is an app-only token: no delegated scope, no nonce, and its `idtyp` is `app` (or its subject is its object id). A person's token is never accepted here.
- The roles in the token are not used. Before the app trusts an agent, and again whenever its last check is more than a minute old, it asks Microsoft Graph whether the agent still exists and is enabled, and which of SimpleArchitecture's app roles it has.
- A token that fails a check gets `401`, like any unknown token. An agent with no Viewer or Modeller role gets `403`.

### Revoke or block an agent

- **In Entra ID:** remove its app role assignment, or disable or delete the agent identity. Its calls stop within a minute, even while its token is still valid. Microsoft Graph can take a little longer to show a recent change everywhere.
- **In the app:** **Admin → Connected apps → Autonomous agents** lists each agent that has called, with its name, roles, first and last call and status. **Block** stops an agent at once, whatever Entra ID says; **Unblock** lets it call again. Both are recorded in the audit trail, as is an agent's first call.
- When Graph can't be reached, or refuses the app (for example because the permission is missing or has no admin consent), an agent whose last check is more than a minute old gets `503` until Graph answers. The app's log says why (**Admin → Logs**).
- An agent that isn't blocked and hasn't called for 30 days is removed from the list. It shows again at its next call. A blocked agent stays.

## For hosts

claude.ai and Claude Desktop don't call the app from the user's computer: they call it from Anthropic's servers, from the published range `160.79.104.0/21` ([Anthropic's IP addresses](https://platform.claude.com/docs/en/api/ip-addresses)). So these paths must be reachable from there over https:

- `/.well-known/` (the OAuth metadata)
- `/oauth/register`
- `/oauth/token`
- `/mcp`

Only the user's browser opens `/oauth/authorize` and the sign-in pages. If you don't want Anthropic's servers to reach the app, keep those paths closed: Claude Code works from the user's own computer. There is nothing to set up: the app is its own small OAuth server for agents, built from `APP_DOMAIN`. The security rules are in the [security overview](security-overview.md#ai-agents-mcp).

## If something goes wrong

- **"This request isn't valid"**: the request expired (after 10 minutes), was already used, came from an agent the app doesn't know, or wasn't one the app accepts. Connect again from the agent. If Claude Code keeps showing this page, choose **Clear authentication** for the server in `/mcp` (or run `claude mcp logout simplearchitecture`) and connect again.
- **The agent says it can't change the model**: you don't have the Modeller role. The app checks your roles again about every 5 minutes, so once you have the Modeller role, the agent can change the model within a few minutes, without connecting again. Some agents read the list of tools only when they connect: if yours doesn't offer the change tools then, disconnect and connect again. A connection made before version 0.77.0 keeps the roles you had when you allowed it: connect again.
- **The agent finds no tools for the models**: you have the Admin role only. Ask an administrator for the Viewer or Modeller role, or tick it for yourself under **Admin → Users & SSO** when the app keeps its own users.
- **"You can't connect an AI agent yet"**: you have no role in SimpleArchitecture. Ask an administrator to give you the Viewer, Modeller or Admin role.
- **The agent says it isn't authorised or needs to sign in again**: the connection was unused for 30 days, your access changed, it was disconnected, or (for an older connection) its end date passed. Connect again.
- **The agent says the service is unavailable**: the app can't reach your sign-in provider to check your access, and the last check is more than an hour old. Try again later.
- **An autonomous agent gets `401`**: its token isn't a v2.0 access token for SimpleArchitecture (check `requestedAccessTokenVersion` and the scope `api://<client id>/.default`), it is a token for a person, the agent is disabled or deleted in Entra ID, or people don't sign in with Entra ID.
- **An autonomous agent gets `403`**: it has no Viewer or Modeller app role (Admin alone isn't enough, or the role doesn't allow applications), or an Admin blocked it.
- **An autonomous agent gets `503`**: the app can't ask Microsoft Graph about it. **Admin → Logs** names the reason; usually the Application.Read.All permission or its admin consent is missing.
- **claude.ai says it couldn't reach the server, or the sign-in never starts**: Anthropic's servers can't reach the app. Check that the paths above are open to `160.79.104.0/21`.
