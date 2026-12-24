# Assignment 9: testing matrix and pull-request gates

Covers both repositories: **nivibox-be** (this repo) and **nivibox-fe**.
Every result below comes from an actual local run on 2026-12-21 (Windows,
Node 24, PostgreSQL 17, fresh `nivibox_test` database built by
`npm run db:migrate:test`). CI runs the same commands on Ubuntu with Node 22,
PostgreSQL 16 and Redis 7.

## Summary

| Suite | Command | Type | Local result |
| --- | --- | --- | --- |
| Backend unit (no DB) | `npm run test:unit` | unit | **32 / 32 passed** |
| Backend full suite | `npm test` | unit + DB + API/integration | **450 tests: 434 passed, 0 failed, 16 skipped** |
| Frontend | `npm test` (nivibox-fe) | unit / component | **33 / 33 passed** (5 files) |
| Frontend lint and build | `npm run lint`, `npm run build` | static / build | no problems; build succeeds |
| Browser journey | `npm test` in `e2e/` | browser end-to-end | **52 / 52 steps passed**, 0 console errors, 0 page errors, 0 unexpected HTTP errors |

The 16 skipped backend tests: 13 Redis cache tests (no Redis on the local
machine; **CI runs them** with a Redis service) and 3 tests that only apply to
the original sample rows of the development database, which the tests no
longer use.

No test calls OpenAI, Brevo or Stripe: the backend swaps in fakes
(`tests/fakeAi.js`, `tests/fakeModeration.js`, `tests/fakeEmail.js`, fake
Stripe client), the frontend mocks its API modules and Sentry, and CI sets
every external key to an empty value.

## New in Assignment 9

### Backend: unit tests (`tests/unit/`, no database)

| Case | Type | Result |
| --- | --- | --- |
| Pagination: defaults (missing and empty values give 20 / 0) | unit | pass |
| Pagination: limit 1 and 100 accepted; 0 and 101 rejected (not clamped) | unit | pass |
| Pagination: offset 0 and 2147483647 accepted; 2147483648 rejected | unit | pass |
| Pagination: `-1`, `1.5`, `abc`, `10abc`, `" 10"`, `1e2`, `0x10`, repeated parameter rejected; both errors reported together | unit | pass |
| Session cookie: HttpOnly, SameSite=Lax, path `/`; Secure only in production | unit | pass |
| Session cookie: maxAge follows expiry and is 0 (never negative) for an expired session; clear uses identical attributes | unit | pass |
| Stripe config: empty = payments off with server defaults 500 USD / 30 min | unit | pass |
| Stripe config: live keys (`sk_live_`, `rk_live_`, `rkcs_live_`) refused; non-test key and bad webhook secret refused; secret never in the error | unit | pass |
| Stripe config: price 50 and 99999 accepted; 49, 100000, decimals, negatives refused; currency only USD/EUR/GBP; config frozen | unit | pass |
| Test-DB guard: only `*_test` databases; migrations in filename order without `*.down.sql` | unit | pass |

### Backend: SQL rules (`tests/sql-rules.test.js`, real PostgreSQL, rolled back)

`services/visibility.js` and `utils/nameChange.js` are SQL fragments, so
they are evaluated by PostgreSQL inside one transaction that is rolled back.

| Case | Type | Result |
| --- | --- | --- |
| Owner sees own public, private, pending and rejected posts | DB | pass |
| Another user sees only the published public post | DB | pass |
| Block in either direction hides every post | DB | pass |
| Interaction (like/comment) only on published posts; private open to its owner only; none for blocked users | DB | pass |
| Sharing: only published public posts, never to a blocked user, private never (even to the author) | DB | pass |
| Pending comment visible only to its author | DB | pass |
| Name change: never changed = allowed; **5 days 23 hours = blocked**, available exactly 1 hour later; 1 second before 6 days = blocked; **exactly 6 days** and later = allowed; only the newest change counts | DB | pass |

### Backend: API gaps (`tests/private-posts.test.js`, real HTTP + DB)

| Case | Type | Result |
| --- | --- | --- |
| Another user cannot open a private post, its comments or replies (404 identical to a missing post) | API/integration | pass |
| Private post missing from the other user's feed and from the author's profile as they see it | API/integration | pass |
| Another user cannot like, comment on or reply in a private post; nothing stored | API/integration | pass |
| Another user cannot edit or delete the hidden comment | API/integration | pass |
| Switching to public shows the post and its comment | API/integration | pass |
| Login and registration from a foreign Origin: 403, no session cookie, no account | API/integration | pass |
| Logout from a foreign Origin does not end the real session | API/integration | pass |
| No password hash, token or token hash in any response | API/integration | pass |

### Frontend (nivibox-fe, Vitest + React Testing Library + jsdom)

| File | Case | Type | Result |
| --- | --- | --- | --- |
| `PostForm.test.jsx` | Title, body, category Tech and private visibility give exact `onSubmit('Hello', 'A post', 'Tech', 'private', { mentions: [], gptConsent: false })` | component | pass |
| | Public post sends `gptConsent: undefined` | component | pass |
| | Successful submit clears all fields and resets visibility | component | pass |
| | Rejected submit shows the server message as an alert and keeps the text | component | pass |
| | Private @GPT: blocked without consent; with consent sends `mentions: [{ userId: 99 }], gptConsent: true` | component | pass |
| | Private, no consent, hand-typed "@GPT": no mention, `gptConsent: false` | component | pass |
| `MentionTextarea.test.jsx` | Typing @ opens the list with GPT (`loadMentionables` mocked) | component | pass |
| | Keyboard pick inserts `@GPT ` and selects `{ userId, name, type }` | component | pass |
| | Hand-typed "@GPT" creates no mention metadata | component | pass |
| | Escape closes the list without selecting | component | pass |
| | Blocked mention shows the reason and cannot be picked by keyboard or mouse | component | pass |
| | Deleting the token clears the selection; empty mention list opens nothing | component | pass |
| `RouteGuards.test.jsx` | Loader while the session is checked | component | pass |
| | Guest is redirected to login (remembering the page), also from admin pages | component | pass |
| | Ordinary user gets "Page not found" on the admin page; admin sees it | component | pass |
| | Signed-in user on /login is sent to the feed | component | pass |
| `AuthProvider.test.jsx` | /auth/me restores the user; 401 = guest without error; other failures show the error | component | pass |
| | Login and logout update the UI; nothing in localStorage, sessionStorage or document.cookie | component | pass |
| | A 401 from a protected API call signs out; 401 from /auth/me or /auth/login, and a 403, do not | component | pass |
| `BadgePayments.test.jsx` | Pending payment never shows the badge as active | component | pass |
| | Only a server-reported active badge shows "active" and disables buying | component | pass |
| | Buy sends no amount or user id and redirects to the server's Checkout URL | component | pass |
| | Payments not configured on the server: buying disabled | component | pass |
| | Returning to the success URL is not proof: pending shows "waiting", no badge | component | pass |
| | Badge shown only when the server reports it; failed payment says no badge was granted | component | pass |

### Browser end-to-end (`e2e/run.js`, real Edge + backend + `nivibox_test`)

Updated for the current app instead of adding a second suite:

- It now reads `backend/.env.test` and refuses any database not named `*_test`.
- The default backend path was fixed (it pointed at `backend/backend`).
- Without an OpenAI key every post and comment waits for review. User C is made
  an admin in the test database, approves A's post on the **Review queue page**,
  and the remaining pending items are approved through the admin API.
- The design audit found a coloured border on the Assignment 8 "Sandbox / test
  mode" tag. Fixed in nivibox-fe `src/App.css`.

Required journey, all passing: **register (3 users) → log in → create post →
admin approves → another user comments → reply → log out → old cookie
rejected → guest is redirected from /chats to /login → log back in returns to
the requested page.** The rest of the 52 steps (chats, blocking, photos, name
cooldown, design rules at 1280 px and 375 px, ...) pass as well.

`e2e/scenarios.js` (API scenarios from an earlier assignment) predates AI
moderation and needs updating for pending content. Its checks are covered by
the backend API suite above.

## Pull requests and checks

Required status checks: **backend-checks** (nivibox-be) and
**frontend-checks** (nivibox-fe), from `.github/workflows/ci.yml`. Both run on
pull requests and pushes to `development` and `main`. No deployment, no secrets.

`development` and `main` are protected in both repositories: a pull request, one
approval and an up-to-date green required check are needed, with no bypass for
administrators. Backend PR 4 was merged before this protection was turned on.

| Repo | PR | Link | Checks |
| --- | --- | --- | --- |
| nivibox-be | `feature/tests-and-ci -> development` | [PR 4](https://github.com/sakeenabatool/nivibox-be/pull/4) | [green](https://github.com/sakeenabatool/nivibox-be/actions/runs/51585710038) |
| nivibox-be | `development -> main` | [PR 5](https://github.com/sakeenabatool/nivibox-be/pull/5) | see [checks](https://github.com/sakeenabatool/nivibox-be/pull/5/checks) |
| nivibox-fe | `feature/tests-and-ci -> development` | [PR 3](https://github.com/sakeenabatool/nivibox-fe/pull/3) | red-to-green example: [red](https://github.com/sakeenabatool/nivibox-fe/actions/runs/50802356259), then [checks](https://github.com/sakeenabatool/nivibox-fe/pull/3/checks) after the demo test was removed |
| nivibox-fe | `development -> main` | [PR 4](https://github.com/sakeenabatool/nivibox-fe/pull/4) | runs once PR 3 is merged; see [checks](https://github.com/sakeenabatool/nivibox-fe/pull/4/checks) |

Screenshots (redact account data, keys, cookies, payment details and private
post or chat text): `evidence/assignment-9/`.
