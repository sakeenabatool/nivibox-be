# Email notifications (Brevo)

Nivibox emails users about activity through **Brevo's transactional email API**
(`POST https://api.brevo.com/v3/smtp/email`). Brevo is called only from the
Node.js server, using the built-in `fetch`, so no extra package is needed. The browser never
sees the key.

| Where | What |
|---|---|
| `backend/config/email.js` | Settings, validated at startup (the key is hidden from logs) |
| `backend/services/emailClient.js` | The Brevo HTTP call, timeout, safe error codes |
| `backend/services/emailTemplates.js` | Subjects and HTML/text bodies (all user text escaped) |
| `backend/services/notificationService.js` | Who gets which email, throttling, preferences |
| `database/migrations/009_email_notifications.sql` | `users.email_notifications` (opt-out) |
| `backend/tests/email-notifications.test.js`, `tests/fakeEmail.js` | Tests (Brevo is faked) |

## Setup

1. Run the migration once, after 001–008:
   ```bash
   psql -U postgres -d nivibox_sql_practice -v ON_ERROR_STOP=1 -f database/migrations/009_email_notifications.sql
   ```
2. In Brevo: **Settings → SMTP & API → API Keys → Generate a new API key**.
   Use an **API key** (`xkeysib-…`); an SMTP key (`xsmtpsib-…`) does not work.
3. Put it in `backend/.env` (git-ignored). Never commit it:

| Variable | Default | Meaning |
|---|---|---|
| `BREVO_API_KEY` | *(empty)* | Brevo v3 API key. Empty = no emails are sent (everything else works). |
| `BREVO_SENDER_EMAIL` | — | Required with a key. Must be a **verified sender** in Brevo (Senders, Domains & Dedicated IPs). |
| `BREVO_SENDER_NAME` | `Nivibox` | Display name. |
| `APP_BASE_URL` | `CLIENT_ORIGIN` | Base for links in emails, e.g. `https://nivibox.example.com`. |

If a value is invalid, the server refuses to start and names the variable without printing its value.

**Deliverability:** Gmail, Yahoo and Microsoft reject or spam-folder mail that
claims to be from a free-mail address (e.g. `@gmail.com`) but is sent by another
service. For real use, authenticate your own domain in Brevo (DKIM + DMARC) and
send from an address on it.

## What is sent

| Event | Recipient | Notes |
|---|---|---|
| Registration | the new user | Welcome email |
| Top-level comment | post author | Only if the comment is **published** (not held for review) |
| Reply | parent comment's author | Same |
| Like | post author | At most once per (post, liker) per 24 h |
| Chat message | the other participant | At most once per chat per 10 min. The message text is **never** emailed |
| Post shared | recipient | |
| Admin approves a held post | post author | "Your post … was approved", with a link |
| Admin rejects a held post | post author | "Your post … was not approved", with the moderator's reason |

Nobody is emailed about their own actions, across a block (either direction),
or after turning notifications off.
Moderation decision emails ignore blocks (they are about the author's own post)
but respect the opt-out.

Sending runs **in the background**: the API response never waits for Brevo, and
a failure is logged as `[email] <event> failed: <CODE> (HTTP <status>)`. A
failure never reaches the user. Throttling is in memory, so it resets on restart
and is per-process.

## Opt-out API

- `GET /api/users/me/notifications` → `{ "settings": { "emailNotifications": true } }`
- `PUT /api/users/me/notifications` with `{ "emailNotifications": false }` (a JSON boolean) → same shape

Both need a session. The change is an audited `UPDATE` on `users`.

## Tests

`tests/helpers.js` installs a fake Brevo transport for **every** suite. Tests
never send email, even if `backend/.env` holds a real key. `npm test` runs them.
