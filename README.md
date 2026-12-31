# Nivibox backend

Express 5 + PostgreSQL API for the Nivibox social app.

```
npm install
cp .env.example .env      # then fill in your own values (never commit .env)
npm run dev               # API on PORT (default 5000)
```

Apply the SQL files in `migrations/` in order (`001` … `012`) to the development
database, for example:
`psql -U postgres -d <db> -v ON_ERROR_STOP=1 -f migrations/010_gpt_mentions.sql`.

## Tests (Assignment 9)

Requires **Node 22.9 or later** (CI uses Node 22; developed on Node 24) and
PostgreSQL. The tests never use the development database.

One-time setup of a dedicated, disposable test database (as `postgres`):

```sql
CREATE ROLE nivibox_test LOGIN PASSWORD 'test_only_password';
CREATE DATABASE nivibox_test OWNER nivibox_test;
```

Then:

```
cp .env.test.example .env.test   # gitignored; overrides .env for tests only
npm ci
npm run test:unit                # pure logic, no database (fast)
npm run db:migrate:test          # drops + rebuilds nivibox_test from migrations/
npm test                         # unit + database + API tests (about 4 minutes)
```

- **Safety:** `npm test` and `npm run db:migrate:test` refuse to run unless
  `DB_NAME` ends in `_test`. Test users get the `nivibox.test.` e-mail prefix
  and only that run's rows are deleted.
- **No live services:** OpenAI, moderation, Brevo and Stripe are replaced by
  fakes (`tests/fake*.js`, the fake Stripe client in `tests/payments.test.js`),
  and `.env.test` blanks their keys.
- **Redis** is optional locally: without it the 13 cache tests are reported as
  skipped. CI runs them against a Redis service container.
- **Layout:** `tests/unit/` = pure unit tests; `tests/sql-rules.test.js` =
  visibility and name-change SQL evaluated in a rolled-back transaction; the
  other files = API/integration tests over real HTTP (`tests/helpers.js`).
- **Browser end-to-end:** `e2e/` (`npm run journey` for the Assignment 9
  journey, `npm test` for the full browser suite). Start the backend against
  `nivibox_test` and the frontend first.

### Branches and pull requests

- `main`: reviewed releases. `development`: integration branch. Work on
  `feature/short-description` branches cut from the latest `development`.
- PR `feature/* -> development`, then PR `development -> main`. The
  **backend-checks** job (`.github/workflows/ci.yml`) runs on both: Postgres 16
  and Redis 7 service containers, `npm run test:unit`,
  `npm run db:migrate:test`, `npm test`. Merge only when it is green and a
  reviewer has approved. Nothing is deployed.

| Feature | Docs |
| --- | --- |
| ChatGPT, Claude and Antigravity plugin: setup, architecture, safety, tests | [docs/AGENT_PLUGIN.md](docs/AGENT_PLUGIN.md) |
| Email notifications (Brevo) | [docs/EMAIL_NOTIFICATIONS.md](docs/EMAIL_NOTIFICATIONS.md) |
| @GPT mentions: env vars, worker (`npm run worker`), and how duplicates and private content are prevented | [docs/GPT_MENTIONS.md](docs/GPT_MENTIONS.md) |
| Sentry error monitoring, tracing and privacy (`npm start` preloads `instrument.js`) | [docs/SENTRY.md](docs/SENTRY.md) |
| Assignment 9 testing matrix, CI checks and PR workflow | [docs/TESTING_MATRIX.md](docs/TESTING_MATRIX.md) |
| Stripe SANDBOX payments for the official profile badge: setup, `stripe listen`, migration 011, API contract, test plan | [docs/STRIPE_PAYMENTS.md](docs/STRIPE_PAYMENTS.md) |
