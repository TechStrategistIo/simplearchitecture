# SimpleArchitecture guide

Every page of the guide, grouped by who it is for. The [front page](../README.md) says what SimpleArchitecture is and how to run it quickly.

## Using the app

- [Using the app](using-the-app.md): the spaces and roles, opening a model, the parts of the screen, finding elements, the catalog.
- [The canvas](canvas.md): what the canvas shows, Show Viewpoints, Group by, adding, moving and removing cards, Tidy relations.
- [Modelling](modelling.md): creating and changing elements and relationships.
- [Views](views.md): saving, opening, arranging and organising views.
- [Keyboard shortcuts](keyboard-shortcuts.md): every key, in tables.
- [Connect an AI agent](connect-an-ai-agent.md): let Claude or another MCP client read your models, for Viewers and Modellers, and for Modellers add and change elements and relationships.

## For Admins

- [The Admin space](admin.md): models, properties, branding, the database status, connected apps and the logs.
- [Import and export](import-and-export.md): JSON Graph Format and ArchiMate files.
- [Properties](properties.md): the properties an Admin defines for elements and relationships.

## Hosting

- [Run with Docker Compose](docker-compose.md): the quickest way to run it, on one machine.
- [Hosting the image](hosting.md): the image, its settings, the https proxy and upgrades, on any container host.
- [Sign-in and roles](sign-in.md): sign in with local users, or set up your OpenID Connect provider, and the three roles.
- [Azure examples](azure.md): Microsoft Entra ID, Azure App Service and Azure Kubernetes Service.
- [Database](database.md): set up PostgreSQL.

## Security

- [Security overview](security-overview.md): for IT and security teams. What is stored, what the app connects to, how it protects itself, and how to verify a release.
- [SECURITY.md](../SECURITY.md): how to report a vulnerability.

## Development

- [Development](development.md): build and run SimpleArchitecture from source, and how releases are made.

## Reference

- [The default metamodel](../metamodel/default-metamodel.md): the element and relationship types and their standard properties, and the JSON Graph Format template.
- Release notes: what each version brings. Read them before you upgrade.
  - [0.83.0](releases/v0.83.0.md): An Admin tests SSO first and turns it on in a second step. A token file from any platform can replace the client secret.
  - [0.82.1](releases/v0.82.1.md): In the details panel, a description uses the full width of its column.
  - [0.82.0](releases/v0.82.0.md): Each role opens its own space only: Viewer opens Viewing, Modeller opens Modelling and Admin opens Admin, and a person can have several. **Check everyone's roles when you upgrade.**
  - [0.81.1](releases/v0.81.1.md): On Admin → Logs, a wrong date range moves focus to the date to correct, and screen readers read the error.
  - [0.81.0](releases/v0.81.0.md): Local users are the default sign-in, by email address and with one or more roles each, with a first Admin from `INITIAL_ADMIN_PASSWORD` and a random first password for each new user. An Admin can turn SSO with an OpenID Connect provider on in the app.
  - [0.80.0](releases/v0.80.0.md): A new database starts with a made-up demo model, which an Admin can delete.
  - [0.79.1](releases/v0.79.1.md): Rate limits on the OAuth metadata documents and the consent page, and a faster check of labels with many spaces.
  - [0.79.0](releases/v0.79.0.md): Autonomous AI agents with a Microsoft Entra Agent ID (or another service principal) can use the MCP server, with roles checked live at Microsoft Graph and Block in Admin → Connected apps.
  - [0.78.0](releases/v0.78.0.md): Sign-in without an OpenID Connect provider (`OIDC_ENABLED=false`): the app keeps its own users, managed in Admin → Users, with a first `admin` from `LOCAL_ADMIN_PASSWORD`.
  - [0.77.0](releases/v0.77.0.md): AI agent connections no longer end after 7 days: they last until disconnected, unused for 30 days, or the user's access changes, with roles rechecked at the sign-in provider every 5 minutes.
  - [0.76.0](releases/v0.76.0.md): One layout for the details panel: round Copy link and Delete buttons, one collapsible Properties section in a shared order, Relationships collapsed, and a three-option Architecture state for elements.
  - [0.75.0](releases/v0.75.0.md): Admin → Logs shows the entries as text, one per line; `get_logs` masks user ids and client addresses for AI agents.
  - [0.74.6](releases/v0.74.6.md): The app downloads much less before first use; Admin and Help pages and the diagram layout engine load when first needed.
  - [0.74.4](releases/v0.74.4.md): A failed save in the details panel is announced once to screen-reader users, not twice.
  - [0.74.3](releases/v0.74.3.md): The guide index lists the logs in Admin, Viewing help gives the `Esc` key in a relationship's details, and the security policy is reworded.
  - [0.74.2](releases/v0.74.2.md): Each read of the logs in Admin → Logs is recorded with who read them.
  - [0.74.1](releases/v0.74.1.md): Admin → Logs shows the right hours when the date range crosses a clock change.
  - [0.74.0](releases/v0.74.0.md): Admins can read the application logs in the Admin space and through the MCP endpoint, for a chosen date range.
  - [0.73.0](releases/v0.73.0.md): AI agents can add and change elements and relationships for Modellers, with a preview and a mark in the audit trail.
  - [0.72.0](releases/v0.72.0.md): Help in the app, with a page per space for what you can do, pointer actions and keyboard shortcuts.
  - [0.71.0](releases/v0.71.0.md): Modelling saves changes in the details panel as you go, with no Save button.
  - [0.70.0](releases/v0.70.0.md): a product title, a logo for the Dark theme and an app icon in Admin → Branding.
  - [0.69.0](releases/v0.69.0.md): lines between cards apart both ways take one corner, into the top of the lower card.
  - [0.68.0](releases/v0.68.0.md): lines take the short way between their cards, and Tidy up is removed.
  - [0.67.1](releases/v0.67.1.md): lines from a card inside a container cross its header beside the name.
  - [0.67.0](releases/v0.67.0.md): lines between cards above and below each other use the facing top and bottom.
  - [0.66.0](releases/v0.66.0.md): select several cards and move them together.
  - [0.65.2](releases/v0.65.2.md): straight lines between a Stakeholder circle and a card.
  - [0.65.0](releases/v0.65.0.md): AI agents can read a model's views.
  - [0.64.0](releases/v0.64.0.md): lines go round the cards in their way.
  - [0.63.0](releases/v0.63.0.md): element properties defined by an Admin.
  - [0.60.0 (beta)](releases/v0.60.0.md): the first public release.
