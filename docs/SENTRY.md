# Sentry error monitoring and tracing (Assignment 7)

Two Sentry projects in the `rental-properties` organisation:

| Repo | Sentry project | SDK | Env variable |
| --- | --- | --- | --- |
| nivibox-be (Express 5) | `nivibox-be` (Node/Express) | `@sentry/node` 11 | `SENTRY_DSN` |
| nivibox-fe (React 19 + Vite) | `nivibox-fe` (React) | `@sentry/react` 11 | `VITE_SENTRY_DSN` |

Without a DSN, Sentry is switched off: every `Sentry.*` call does nothing and
the app behaves exactly as before. `npm test` never sends anything.

## Setup

### Backend

1. Put these in `backend/.env` (gitignored). `.env.example` lists them with
   empty values.

   ```
   SENTRY_DSN=<nivibox-be DSN>
   SENTRY_ENVIRONMENT=development
   SENTRY_RELEASE=nivibox@development     # same value as the frontend
   SENTRY_TRACES_SAMPLE_RATE=1.0          # 0.1 is the default in production
   SENTRY_DEBUG_ROUTES=true               # demo only: POST /api/debug/sentry-error
   ```

2. Start the app with `npm start`, `npm run dev` or `npm run worker`. All three
   run `node --import ./instrument.js …`. `instrument.js` loads `.env` and
   starts Sentry before Express, pg and Redis are imported, so they can be
   traced.
   - The startup log says `Sentry enabled: environment=… release=…` or
     `Sentry disabled`.
   - An invalid DSN or sample rate stops startup with a clear message.
   - `app.js` still exports the app, and `npm test` does not preload Sentry.

### Frontend

Put these in `frontend/.env.local` (gitignored):

```
VITE_SENTRY_DSN=<nivibox-fe DSN>
VITE_SENTRY_ENVIRONMENT=development
VITE_SENTRY_RELEASE=nivibox@development
VITE_SENTRY_TRACES_SAMPLE_RATE=1.0
VITE_SENTRY_DEBUG_TOOLS=true               # demo only: the /debug/sentry page
```

The browser DSN only identifies the project, and it appears in the built
JavaScript by design. The auth token used to upload source maps is a secret.
It is never a `VITE_` variable (see [Source maps](#source-maps)).

## What gets reported

### Backend

- **Single capture point.** `middleware/errorHandler.js` is the only place
  request errors are captured. Express's automatic capture is turned off with
  `expressIntegration({ shouldHandleError: false })`, so each error is
  reported once.
- **What is reported:** only unexpected server errors (status ≥ 500). 503
  `AI_NOT_CONFIGURED` is excluded because it is an expected state.
- **What is not reported:** 400 validation, 401, 403 (including the CSRF
  origin check), 404, 409, 413 and 429 never create an issue. The JSON error
  response and the status codes are unchanged.
- **Tags:** only bounded values are added: `route` (the route pattern, e.g.
  `POST /api/posts/:id/comments`), `error.code` and `http.status_code`.
- **Dedupe is off on the backend.** Without this, the same bug hit by two
  requests would be dropped the second time.
- **Errors outside requests:**
  - Startup failures (missing migrations, database unreachable, port in use)
    are captured with `component=startup`. Sentry is flushed before
    `process.exit`.
  - Unexpected GPT worker errors are captured with `component=gpt-worker` and
    the job id. Expected AI outcomes (timeouts, refusals, empty answers) are
    not reported.
  - `npm run worker` flushes Sentry when it stops.
- **User:** `middleware/authenticate.js` sets the user on the request's own
  scope to `{ id }` only.

### Frontend

- **Startup and routing:**
  - `src/main.jsx` calls `initSentry()` before `createRoot`.
  - React 19's `onUncaughtError` and `onRecoverableError` report through
    `Sentry.reactErrorHandler()`.
  - `<Routes>` is wrapped with `Sentry.wrapReactRouterRouting` (declarative
    React Router v7, no data router), so traces are named by route pattern,
    e.g. `/posts/:postId`.
- **Error boundaries:**
  - `components/AppErrorBoundary.jsx` (a `Sentry.ErrorBoundary`) wraps each
    page inside `Layout`. A broken page shows "Something went wrong on this
    page" with **Try again**, the navbar still works, and moving to another
    page clears the error.
  - A second boundary in `main.jsx` catches anything outside a page.
  - `onCaughtError` is deliberately not set, so an error caught by a boundary
    is not reported twice.
- **API failures:**
  - The Axios client (`src/api/client.js`) passes every failed request to
    `reportApiFailure`. The 401 handling is unchanged.
  - It reports only failures the API cannot see: no response at all (network
    error, timeout or CORS rejection), and 5xx answers that did not come from
    our API (such as a proxy's 502).
  - API 5xx answers are already reported by the backend, in the same trace.
  - Cancelled requests and normal 4xx answers are never reported.
  - Tags: `api.method`, `api.route` (`/posts/:id`, no query) and `api.outcome`.
- **User:** `AuthProvider` sets the Sentry user to `{ id }` after login or
  page load and clears it on logout or a 401.

## Tracing

- **Backend:** incoming Express requests, middleware, PostgreSQL (`pg`) and
  Redis are traced automatically.
- **Browser to API:** the browser sends `sentry-trace` and `baggage` only to
  the API origin derived from `VITE_API_URL` (`tracePropagationTargets`).
- **CORS:** the Express config allows exactly `Content-Type`, `sentry-trace`
  and `baggage`. The origin check is still `CLIENT_ORIGIN` only, and cookies
  still work. A preflight from any other origin gets no
  `Access-Control-Allow-Origin` header.
- **`GET /api/dashboard`:** the response still has the `X-Dashboard-Source`
  header and the console log line. On top of that it has:
  - a `cache.get` span called *dashboard cache lookup*, with `cache.hit`
    true or false;
  - a *dashboard load from PostgreSQL* span, present only when the database
    is used;
  - `dashboard.cache` (`hit`, `miss` or `fallback`) and `dashboard.source`
    (`Redis` or `DB`), set on the request span and as tags.

**Measured locally** (Redis in WSL, 11 Dec 2026):

| Request | `X-Dashboard-Source` | `dashboard.cache` | Request span | Cache lookup | DB load |
| --- | --- | --- | --- | --- | --- |
| First (cold) | DB | miss | 201 ms | 37 ms, `cache.hit=false` | 121 ms |
| Repeat (warm) | Redis | hit | 20–42 ms | 4 ms, `cache.hit=true` | none |
| Redis stopped | DB | fallback | 41–131 ms | fails fast | 25–80 ms |

The cold request spends most of its time in PostgreSQL, running several
aggregate queries for the user's posts over the period. The warm request is
a single Redis `GET`, and the database span disappears from the trace. With
Redis down, the cache lookup fails within its 250 ms timeout and the request
falls back to the database.

## Privacy

There are three layers of protection.

1. **The SDK collects nothing personal.** `dataCollection` is set the same way
   in both apps:
   - off: `userInfo`, `cookies`, `httpHeaders`, `urlQueryParams`,
     `databaseQueryData`, `stackFrameVariables`;
   - empty: `httpBodies` is `[]`;
   - inputs and outputs off: `genAI` (the OpenAI integration records no
     prompts or answers) and `mcp`;
   - off: GraphQL documents and variables, and queue payloads;
   - `includeServerName: false` on the backend.

   Session Replay is not installed, console breadcrumbs are disabled, and
   console logs are not sent.
2. **Every event, breadcrumb and span is scrubbed before it is sent.** This
   is done by `utils/telemetryScrub.js`, which has an identical copy in
   `frontend/src/utils/`.
   - **URLs:** the query string and fragment are removed, and avatar file
     names (private profile photos) are replaced with `[file]`.
   - **Free text:** e-mail addresses, OpenAI, Brevo and Sentry keys, bearer
     tokens and `password=`/`token=`-style values are masked.
   - **Request data:** only the method and the path are kept. Request body,
     cookies, headers, `extra` and unknown contexts are dropped.
   - **Users:** reduced to `{ id }`.
   - **Breadcrumbs:** console breadcrumbs are dropped, HTTP breadcrumbs keep
     only method, status and path, and attribute values are removed from
     click breadcrumbs.
   - **Spans:** header, cookie, body, query, client-IP and AI-content
     attributes are dropped, and Redis statements keep only the command and
     the key.
3. **Sentry project settings** (Settings > Security & Privacy, on both
   projects):
   - *Data Scrubber* and *Use Default Scrubbers* are on.
   - *Prevent Storing of IP Addresses* is on.
   - Extra sensitive fields: `email`, `password`, `token`, `session`,
     `cookie`, `authorization`, `body`, `message_body`, `privatePost`.

**Event check (11 Dec 2026).** The backend 500 was triggered with fake
private data: post text, a password, an `sk-proj-…` key, an e-mail and a
token in the query string. The stored event contained:

- `request`: `{ method: "POST", url: "http://localhost:5000/api/debug/sentry-error" }`, with no data, query, headers or cookies;
- `user`: `{ id: "2305" }`, with no e-mail, name or IP;
- tags: `environment`, `release`, `route`, `error.code`, `http.status_code`
  and `transaction`;
- none of the fake values, the user's name or the user's e-mail.

The browser render-error event was also checked. Its breadcrumbs hold only
click selectors (attribute values removed) and HTTP method, status and path.

**Known limitation:** Sentry derives a coarse location (country, region and
city) from the address of the connection that sends the event. The IP
address itself is not stored.

## Source maps

- **When maps are built:** `vite.config.js` builds them (`sourcemap: 'hidden'`)
  and uploads them with `@sentry/vite-plugin` only when all three build
  credentials are set. Without them, the build has no source maps at all.
- **Maps are never served:** the plugin deletes the `.map` files after the
  upload. A second step (`removeSourceMaps`) deletes any that are left,
  including when an upload failed.
- **Building with an upload:**

  ```powershell
  $env:SENTRY_AUTH_TOKEN = "<token>"; $env:SENTRY_ORG = "rental-properties"; $env:SENTRY_PROJECT = "nivibox-fe"; npm run build
  ```

  Run this on the build machine only. You can also put the three values in
  `frontend/.env.local`, which is gitignored and not `VITE_`, so they never
  reach the bundle. The release name is `VITE_SENTRY_RELEASE`.
- **Missing credential:** `SENTRY_AUTH_TOKEN` has not been created yet. To
  create one, go to Sentry > Settings > Developer Settings > Organization
  Tokens > Create New Token (scope: project releases / source maps). Until it
  exists, production stack traces point at minified files. In `npm run dev`
  the code is not minified, so stacks are readable without any upload. Upload
  automation belongs in CI (Assignment 9).

## Demo and manual test steps

Run Redis (it lives in WSL here; WSL must stay running), the backend and the
frontend:

```powershell
wsl -d Ubuntu -- bash -lc "redis-cli ping; sleep infinity"
```

```powershell
cd backend; npm start
```

```powershell
cd frontend; npm run dev
```

Set `SENTRY_DEBUG_ROUTES=true` in `backend/.env` and
`VITE_SENTRY_DEBUG_TOOLS=true` in `frontend/.env.local`, then sign in at
http://localhost:5173.

1. **Backend 500, reported once.** Open http://localhost:5173/debug/sentry and
   click **Trigger a backend 500**.
   - The page shows HTTP 500 with the usual
     `{"success":false,"error":{"code":"INTERNAL_ERROR",…}}`.
   - In Sentry, **nivibox-be** gets one new event: *Controlled test error for
     Sentry monitoring*.
   - Open it and check *Request*, *User* and *Tags*: none of the fake text,
     password, e-mail or token appears.
2. **Expected errors are not reported.** Click **Trigger a 404**, log in with
   a wrong password, and submit an empty post. No new issue appears in either
   project.
3. **React render error.** Click **Break this page**. The fallback card
   appears with the navbar still working, **Try again** recovers the page,
   and **nivibox-fe** gets one issue.
4. **Trace from browser to API.** Open the backend event from step 1 and
   click *View full trace*. The trace contains the browser's `http.client`
   span and the backend `http.server`, middleware and `db` spans.
5. **Cache comparison.**
   - Open **Dashboard** and reload it. The backend log shows `cache=miss` and
     then `cache=hit`, and DevTools shows `X-Dashboard-Source: DB` and then
     `Redis`.
   - In Sentry, go to Explore > Traces and search `span.op:cache.get`.
   - Compare the two `GET /api/dashboard` spans. The miss has a *dashboard
     load from PostgreSQL* child span; the hit does not.
6. **More controlled failures** (same page). Each creates exactly one issue:

   | Button | Project | What it shows |
   | --- | --- | --- |
   | Trigger a database error | nivibox-be | A PostgreSQL error (missing table) becomes the safe 500; the trace shows the failed `db` span |
   | Start a failing background job | nivibox-be | Answers 202, fails half a second later outside the request; tagged `component=background-demo`, the server keeps running |
   | Crash a click handler | nivibox-fe | An event-handler error: no fallback screen, caught by the global handler |
   | Reject a promise | nivibox-fe | An unhandled promise rejection |
   | Trigger a network failure | nivibox-fe | A request with no response: `ApiRequestError`, `api.outcome=network_error` |
7. **Normal app still works.** Log in and out, use the feed, and open the
   dashboard.

Automated: `npm test` in the backend includes `tests/sentry.test.js`. It uses
a fake Sentry transport and covers the config rules, one event per 500, no
events for 400/401/403/404, the event payload privacy check and the scrubber
unit tests.
