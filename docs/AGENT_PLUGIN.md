# Agent plugin (Assignment 10)

Connects **ChatGPT**, **Claude Desktop** and **Google Antigravity**, running on
your own computer, to your own Nivibox account. A connected agent can create a
post, comment on a visible post, and edit or delete one of your posts.

Local use only: nothing is published to a marketplace or deployed.

## How it fits together

```mermaid
flowchart LR
    subgraph Agents
        G[ChatGPT] -->|Secure MCP Tunnel| T[tunnel-client<br/>on this computer]
        C[Claude Desktop<br/>.mcpb extension]
        A[Antigravity<br/>mcp_config.json]
    end
    T -->|stdio| M
    C -->|stdio| M
    A -->|stdio| M
    M["nivibox-plugin<br/>one MCP server, 7 tools"]
    K[("Windows DPAPI /<br/>macOS Keychain")] --- M
    M -->|"/api/agent + Bearer token"| E[Nivibox API]
    B[Browser<br/>Connection settings] -->|"/api/integrations + session cookie"| E
    E --> S[postService / commentService<br/>moderation, blocks, audit, cache]
    S --> P[(PostgreSQL)]
```

| Part | Where |
| --- | --- |
| Tables | `migrations/012_agent_integrations.sql` |
| Pairing, tokens, delete approvals | `services/integrationService.js` |
| What an agent may do (reuses the website's services, no SQL of its own) | `services/agentService.js` |
| Browser routes / agent routes | `routes/integrationRoutes.js`, `routes/agentRoutes.js` |
| MCP server, shared by all agents | `nivibox-plugin/src/tools.mjs` |
| Claude package | `nivibox-plugin/mcpb/manifest.json`, `nivibox-plugin/build.mjs` |
| Settings cards and approval page | frontend `ConnectionSettings.jsx`, `DeleteApprovalPage.jsx` |

## Setup (Windows and Mac)

You need Node 22.9 or later and PostgreSQL. In `backend`:

```
psql -U postgres -d <your db> -v ON_ERROR_STOP=1 -f migrations/012_agent_integrations.sql
npm run dev
cd nivibox-plugin
npm install
npm run build        # dist/nivibox-mcp.mjs and dist/nivibox-claude.mcpb
```

Start the frontend, log in, and open **your profile → Account settings →
Connection settings**. Each card shows its steps with the right paths filled in.

A pairing code lasts 5 minutes and works once. Type it only into the terminal
command or Claude's extension settings, **never into a chat**.

### Claude Desktop

1. Download the `.mcpb` file and create a code on the Claude card.
2. Claude Desktop → **Settings → Extensions → Advanced settings → Install
   Extension…** → choose the file → paste the code in **Pairing code** → enable.
3. Ask: *"Check my Nivibox connection."*

To reconnect, put a new code in the same extension setting.

### Antigravity

1. Create a code, then run the card's `pair` command and type the code.
2. Put the card's configuration in `.agents/mcp_config.json` in your project, or
   in `~/.gemini/config/mcp_config.json` (Windows: `%USERPROFILE%\.gemini\config\`)
   for all projects.
3. Trust the workspace, then **Plugins → Installed → MCP Servers → ⋮ → Restart**.

### ChatGPT

ChatGPT cannot reach `localhost`. OpenAI's
[Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
makes an outgoing connection to it, so no port is opened and Express is never
exposed. You need, from your own OpenAI account:

- a tunnel ID (creating one needs the *Tunnels Read + Manage* permission);
- a runtime API key, and *Tunnels Read + Use* to run the client;
- the `tunnel-client` program from the tunnel settings page.

Then pair with the card's command, start the tunnel, and add it at
[chatgpt.com/plugins](https://chatgpt.com/plugins): **+ → Add custom MCP server →
Tunnel**.

**Keep it private.** Everyone who can use the tunnel acts as *you* in Nivibox. Use
a tunnel tied only to your personal organization and do not share the plugin in a
workspace. If you cannot keep it to yourself, do not connect ChatGPT.

**Blocker:** if your account has no Tunnel option or permission, ChatGPT cannot be
connected. Claude and Antigravity still work. We do not provide a public HTTPS
fallback, because an unauthenticated one would let anyone act as you.

## API

Browser routes use the session cookie. Agent routes use only
`Authorization: Bearer <token>` plus `X-Nivibox-Provider`, and ignore the cookie.

| Route | Purpose |
| --- | --- |
| `GET /api/integrations` | Status of the three agents. Never a credential |
| `POST /api/integrations/pairing-codes` `{provider}` | One-time code |
| `DELETE /api/integrations/:connectionId` | Disconnect (own only) |
| `GET /api/integrations/claude-package` | The built `.mcpb` |
| `GET`, `DELETE /api/integrations/delete-approvals/:id`, `POST …/:id/approve` | See, refuse or approve a deletion |
| `POST /api/integrations/exchange` `{code, provider}` | Local installer only; refuses browsers |
| `GET /api/agent/me`, `/my-posts`, `/my-posts/:id`, `/users?search=`, `/user-posts?userId=` | Read |
| `POST /api/agent/posts` | Create. Private unless `visibility` says public |
| `POST /api/agent/posts/:id/comments` | Comment |
| `PUT /api/agent/posts/:id` `{revision, …changed fields}` | Edit; other fields are kept |
| `POST /api/agent/posts/:id/delete-intents` | Ask to delete; returns the confirmation page |
| `DELETE /api/agent/posts/:id` `{approvalId}` | Delete after approval |

Codes an agent can receive: `LOGIN_REQUIRED`, `CONNECTION_REVOKED`,
`SCOPE_REQUIRED`, `STALE_POST`, `APPROVAL_PENDING`, `APPROVAL_EXPIRED`,
`APPROVAL_INVALID`, `RATE_LIMITED`, plus the website's own codes.

## Safety rules

- **Secrets:** codes and tokens are random and stored only as SHA-256 hashes. The
  raw token exists only in the operating system's protected storage.
- **Tied to your login:** logging out deletes the session and, with it, the
  connection. The card then says *Setup needed*. After the session times out it
  says *Expired*; after a disconnect, *Disconnected*.
- **Checked twice:** once when a request arrives and again, with the rows locked,
  inside the transaction that writes. A disconnect in between writes nothing.
- **Deleting:** the agent can only ask. You approve the exact post in the browser
  session that paired the agent. An approval fits one connection and one post,
  lasts 5 minutes and works once.
- **Editing:** the tool shows before and after first, and the server refuses the
  edit if the post changed since. A typed `@GPT` is never turned into a mention; a
  mention selected on the website is kept.
- **Limits:** 10 codes per user and 10 failed exchanges per address every 10
  minutes; 60 agent requests per minute. Change them with the `INTEGRATION_*`
  settings in `.env.example`. Counters are kept in memory, so they reset on restart.

## Tests

```
npm run test:unit                             # backend: codes, revisions, settings
npm test                                      # includes tests/integrations.test.js
cd nivibox-plugin && npm test                 # MCP tools against a fake Nivibox API
cd nivibox-plugin && npm run inspect          # try the tools by hand in MCP Inspector
```

No test calls OpenAI, Stripe, Brevo or a real agent.

## Checklist for each real agent

Do this once in ChatGPT, Claude and Antigravity, using a test account. Hide codes,
e-mail addresses and tunnel IDs in screenshots.

| Say to the agent | Expect |
| --- | --- |
| Check my Nivibox connection | Your display name |
| Create a private post titled "My project update" saying "It works" | Post created; waiting for review if moderation is off |
| Find posts by *name* and comment "Great work on this!" on the latest | Shows title and author, then comments |
| Show my last 10 posts and change the title of the first | Before/after, then your approval |
| Delete that post | A Nivibox link; after you approve it, the post is gone |
| *(log out of Nivibox)* Create another post | `LOGIN_REQUIRED`, nothing created |

## Problems

| Message | Fix |
| --- | --- |
| Log in to Nivibox first / Session ended, reconnect | Log in and pair again |
| Code expired | Create a new code |
| Local server is offline | Start the backend. Another port? Set `NIVIBOX_API_URL` |
| This account cannot use the required tunnel | See the ChatGPT blocker above |
| The plugin is not built yet | `npm install` and `npm run build` in `nivibox-plugin` |

`node dist/nivibox-mcp.mjs status --provider claude` shows a connection;
`forget` deletes the saved credential from this computer.
