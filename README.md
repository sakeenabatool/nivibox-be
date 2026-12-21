# Nivibox backend

Express 5 + PostgreSQL API for the Nivibox social app.

```
npm install
cp .env.example .env      # then fill in your own values (never commit .env)
npm run dev               # API on PORT (default 5000)
npm test
```

Apply the SQL files in `migrations/` in order (`001` … `011`), for example:
`psql -U postgres -d <db> -v ON_ERROR_STOP=1 -f migrations/010_gpt_mentions.sql`.

| Feature | Docs |
| --- | --- |
| Email notifications (Brevo) | [docs/EMAIL_NOTIFICATIONS.md](docs/EMAIL_NOTIFICATIONS.md) |
| @GPT mentions: env vars, worker (`npm run worker`), and how duplicates and private content are prevented | [docs/GPT_MENTIONS.md](docs/GPT_MENTIONS.md) |
| Sentry error monitoring, tracing and privacy (`npm start` preloads `instrument.js`) | [docs/SENTRY.md](docs/SENTRY.md) |
| Stripe SANDBOX payments for the official profile badge: setup, `stripe listen`, migration 011, API contract, test plan | [docs/STRIPE_PAYMENTS.md](docs/STRIPE_PAYMENTS.md) |
