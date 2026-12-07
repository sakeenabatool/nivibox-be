# Assignment 5 evidence

Everything here can be regenerated. Each script prints PASS/FAIL lines and exits non-zero if any check fails. OpenAI is **mocked** in all of them: no network call is made, and no real key is needed. (`../audit-evidence.json` belongs to the earlier audit-trail assignment and is unchanged.)

| File | What it shows | Regenerate (from the repo root, Git Bash) |
|---|---|---|
| `evidence-output.md` | Request/response transcript with 66 checks, see below | `cd backend && OPENAI_BASE_URL=http://127.0.0.1:9 node ../evidence/assignment5/run-evidence.js` |
| `run-evidence.js` | The script behind `evidence-output.md` | |
| `security-check.txt` / `.js` | Key-leak scan (repo, logs, evidence, React bundle), `.env` handling, admin route guards | `cd frontend && npm run build && cd ../backend && node ../evidence/assignment5/security-check.js` |
| `migrations-roundtrip.txt` / `.sh` | 007 and 008 up → down → up on a **throwaway** database, with schema comparison and data checks | `bash evidence/assignment5/migrations-roundtrip.sh > evidence/assignment5/migrations-roundtrip.txt` |
| `test-run-full.txt` | Full backend suite with the key blanked and OpenAI pointed at a dead port: 306 tests, 293 passed, 0 failed, 13 skipped (Redis had stopped) | `cd backend && OPENAI_API_KEY= OPENAI_BASE_URL=http://127.0.0.1:9 npm test` |
| `test-run-redis.txt` | The 13 Redis cache tests run on their own with Redis up: 13/13 passed | `wsl -e redis-cli ping`, then `node --test --test-concurrency=1 tests/dashboard-cache.test.js` in `backend` |

`evidence-output.md` sections:

1. **Category suggestions:** only valid database ids come back; invented, wrong-case and duplicate ids are dropped; the result is capped at 3; empty list when nothing fits; too-long input gives 400.
2. **Moderation flows:** normal → published; flagged → pending_review with a reason; edit of a published post → re-checked and hidden; flagged comment; moderation timeout → pending_review, retryable, and re-check publishes it.
3. **Admin-only access:** 401 without a session, 403 for an ordinary user, and registration can't create an admin.
4. **Queue, approve, reject:** the queue shows author id and name only, plus the AI details; rejecting needs a reason; the author sees "Rejected" and the reason.
5. **Duplicate decision** → `409 ALREADY_REVIEWED`; two admins at once → exactly one winner; no self-review.
6. **Privacy:** a private post is in the queue marked private; after approval it's still absent from other users' feed, detail and profile; it can't be shared; private text isn't sent to the AI without consent.
7. **Summaries:** the draft isn't saved; only the author can ask; an edited draft is accepted; a post edit marks it outdated; an old draft gives 409; regenerating works; the body is never overwritten.
8. **audit_logs rows** for the review actions (`changed_by` = admin), the `moderation_decisions` rows, and a whole-table scan of `audit_logs` for secrets.
9. **No leak of pending or rejected content to another user** in the feed, category filter, detail, profile, `postCount`, comments, dashboard, chat, or the Redis cache.
10. **No API key in any response body:** the configured key is compared in memory, plus a scan for key-shaped strings.

All scripts create only `nivibox.test.` users and delete everything they created when they finish.

---

## Screenshots to take manually (React)

These need the real app in a browser. Start the backend and frontend (see `AI_README.md` §1).

**Before you start**
- **Accounts:** you need an admin (`npm run seed:admin -- <email>`) and two ordinary users, here called **Alice** and **Bob**.
- **AI key:** the AI screens use the real OpenAI API, so `OPENAI_API_KEY` must be set.
- **Flagged content:** to create flagged content, post the test phrases, for example `You're worthless. Everyone should mock you.`

| # | Screen | How to get there |
|---|---|---|
| 1 | **Nav as admin**, showing the **Review** link | Log in as the admin |
| 2 | **Nav as an ordinary user**, with no Review link | Log in as Alice |
| 3 | **Non-admin opens `/admin/review`** and gets the normal "Page not found" | As Alice, type the URL |
| 4 | **Post form** with the **Who can see it: Public / Private** selector | Feed page, create form |
| 5 | **Author view of a flagged post**: the form notice, the **Pending review** badge and the yellow "Hidden from other people…" note | As Alice, post the harassment phrase |
| 6 | **Same post as Bob**: absent from the feed | As Bob, same moment as #5 (side by side is ideal) |
| 7 | **Admin review queue** with a flagged post and a flagged comment: type, author, content, time, **AI flag details** (categories and score bars) and the **Private** badge on a private item | As the admin, `/admin/review` (create a private flagged post and a flagged comment first) |
| 8 | **Reject without a reason**: the "Write a reason before rejecting" message | Click Reject with an empty reason |
| 9 | **Successful decision**: the green "… approved." / "… rejected." notice, with the item gone | Approve one item, reject another with a reason |
| 10 | **Conflict message** ("Another admin already reviewed this…") | Open the queue as two admins (two browsers), decide the same item in both |
| 11 | **Empty queue state** ("Nothing to review…") | After deciding everything |
| 12 | **Author sees Rejected + reason** on their comment | As the comment's author, open the post |
| 13 | **Moderation error flow**: the "saved, but automated moderation is unavailable…" notice and the Pending review badge | Temporarily blank `OPENAI_API_KEY` in `backend/.env`, restart the backend, then post something; restore the key afterwards |
| 14 | **Suggest categories** with suggestion cards and reasons; a clicked card highlighted and the picker set to it | Create form: write text, click **Suggest categories**, click a card |
| 15 | **Stale suggestions**: faded cards with "The text changed…" after editing the text | Type in the body after #14 |
| 16 | **Private-post consent notice** for category suggestions ("This post is private… will be sent to OpenAI…") | Set Private, click **Suggest categories** |
| 17 | **Suggest summary draft**: the textarea with **Accept / Edit / Discard** and "(not saved yet)" | Your own published post, click **Suggest summary** |
| 18 | **Saved summary** after Accept (optionally after editing the text with Edit) | Click Accept |
| 19 | **Outdated summary**: the **Outdated** badge and the **Regenerate** button | Edit the post's body, save |
| 20 | **Private-post consent notice** for the summary | On a private post, click **Suggest summary** |
| 21 | **AI error state** with **Try again** (or the 429 "Too many AI requests…" message) | Click Suggest categories more than 10 times within a minute, or stop the network |
| 22 | **Private post stays private after approval**: Alice's feed shows it with a Private badge; Bob's feed doesn't | Alice posts privately with the flagged phrase, the admin approves it, then compare both feeds |
| 23 | *(Optional)* **DevTools Network tab** for `POST /api/ai/category-suggestions`, showing the request and response contain no key and the request goes to your backend, not to OpenAI | Browser DevTools while doing #14 |
