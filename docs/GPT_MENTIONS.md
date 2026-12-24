# @GPT mentions (Assignment 6)

Users can mention **GPT**, an AI system account, in a post or a comment. GPT then
answers in the same thread:

| Mention in | GPT's answer appears as |
| --- | --- |
| a post | a top-level comment on that post |
| a comment or reply | a reply to that comment |

GPT's comments carry an **AI** badge (`aiGenerated: true` in the API).

## Setup

1. Apply the migration once, after 001–009:

   ```
   psql -U postgres -d <your_db> -v ON_ERROR_STOP=1 -f migrations/010_gpt_mentions.sql
   ```

   This adds `users.account_type` and seeds the GPT account
   (`account_type = 'ai'`, no password). It also creates `post_mentions`,
   `comment_mentions` and `ai_mention_jobs`, and adds `content_version` to
   posts and comments and `gpt_consent` to posts.
   `migrations/010_gpt_mentions.down.sql` undoes it.

2. In `backend/.env` (see `.env.example`):

   | Variable | Default | Meaning |
   | --- | --- | --- |
   | `OPENAI_API_KEY` | (empty) | Required for GPT. If it is empty, GPT is not offered. |
   | `OPENAI_MODEL` | `gpt-6-luna` | Model for the Responses API call |
   | `GPT_MENTION_WORKER` | `inline` | `inline` runs the worker inside `npm run dev` or `npm start`; `off` means run it separately |
   | `GPT_MENTION_HOURLY_LIMIT` | `20` | GPT requests per user per hour (429 `GPT_MENTION_LIMIT`) |
   | `GPT_MENTION_MAX_ATTEMPTS` | `3` | Attempts per job before it fails |
   | `GPT_MENTION_RETRY_SECONDS` | `15` | First retry delay; it doubles each time |
   | `GPT_MENTION_MAX_OUTPUT_TOKENS` | `400` | Longest answer |
   | `GPT_MENTION_POLL_MS` | `2000` | How often the worker looks for jobs |

3. Run the worker:
   - **Inline (default):** `npm run dev` already runs it.
   - **Separately:** set `GPT_MENTION_WORKER=off` and run `npm run worker` in a
     second terminal. You can start several workers; they never take the same job.

4. Tests: `npm test`. OpenAI and moderation are mocked (`tests/fakeAi.js`,
   `tests/fakeModeration.js`), so no real request is made. Stop a running dev
   server, or set `GPT_MENTION_WORKER=off`, so its worker does not pick up
   the tests' jobs.

## How it works

1. **Editor (frontend).** Typing `@` opens a menu with GPT, labelled **AI**.
   - Keys: arrow keys move, Enter or Tab picks, a click picks, Escape closes.
   - Picking inserts the token `@GPT` and marks it selected. It is shown as a
     chip and in the request as `mentions: [{ userId }]`.
   - A disclosure is shown before submitting: the text and a short excerpt of
     the thread go to OpenAI.
   - Typing the letters `@GPT` without picking them sends no mention, so
     nothing happens.
2. **Save (API).** `POST`/`PUT /api/posts` and the comment and reply routes
   accept `mentions`. `services/mentionService.js` checks:
   - the only mentionable account is GPT;
   - the `@GPT` token is still in the text;
   - for a private post, the owner has ticked *Allow GPT to read this private
     post* (`gptConsent`);
   - the per-user hourly limit.

   Mention rows are saved with the version in which they were added.
3. **Queue.** In the same transaction, `enqueueIfDue` inserts one row into
   `ai_mention_jobs` if all of these hold:
   - the content is published (flagged content waits for admin approval and
     is queued on approval);
   - the author is human;
   - the post is public, or private with the owner's consent;
   - no job exists for this mention yet.
4. **Worker** (`services/gptMentionWorker.js`):
   1. Claims a due job with `FOR UPDATE SKIP LOCKED` and marks it `running`,
      then commits. No lock is held during the OpenAI call.
   2. Builds a bounded context: the post (or an excerpt of it), the comment
      being answered, and the comment that one replies to. Each piece is cut
      to a fixed length and fenced as data. Other comments are never sent.
   3. Calls the Responses API (`OPENAI_MODEL`).
   4. Rejects empty or refused output.
   5. In one transaction: locks the job and the source again and re-checks
      them (deleted, edited, made private, consent withdrawn, author blocked
      GPT). If a check fails, the job is cancelled. Otherwise it inserts the
      comment as the GPT account and marks the job `completed`.
   6. Moderates the answer like any comment. A flagged answer stays hidden in
      `pending_review` for an admin.
   7. On failure it retries with exponential backoff, then marks the job
      `failed` with a safe message that the requester can retry.
5. **Status (frontend).** The post page polls `GET /api/ai-mention-jobs?postId=`
   every 5 s while a job is queued or running.
   - It shows *GPT is thinking…*, the answer, or the error with a **Retry** button.
   - Polling stops when no job is active.

## API

| Route | |
| --- | --- |
| `GET /api/mentionables?query=g` | `[{ id, name: "GPT", type: "ai" }]`, or `[]` if AI is not configured |
| `GET /api/ai-mention-jobs?postId=` | Jobs of a post and its visible comments |
| `GET /api/ai-mention-jobs/:id` | One job (requester only, otherwise 404) |
| `POST /api/ai-mention-jobs/:id/retry` | Re-queues a **failed** job (requester only; otherwise 409 `JOB_NOT_RETRYABLE`) |

Job shape: `{ id, sourceType, sourceId, status, responseCommentId, error, canRetry, createdAt, updatedAt }`.
`status` is one of `queued`, `running`, `completed`, `failed`, `cancelled`.

## The GPT account

GPT is a row in `users` with `account_type = 'ai'`. The database enforces:

- `password_hash` is NULL, so it can never log in;
- its role is `user`, never `admin`;
- a trigger refuses any session for it;
- there is only one AI account.

GPT is also hidden from the people list. It cannot be messaged (403
`AI_ACCOUNT`), followed or blocked, and its profile shows an explanation
instead of those buttons.

## How duplicate answers are prevented

- **One job per mention.** Unique indexes on `(post_id, source_version)` and
  `(comment_id, source_version)` mean a double submit, a retried request or two
  concurrent saves create at most one job (`ON CONFLICT DO NOTHING`).
- **Edits don't re-trigger.** A mention row keeps `added_in_version`. A job is
  created only if no job exists with `source_version >= added_in_version`. Fixing
  a typo in a post that already asked GPT does not ask again. Removing the
  mention and adding it back does.
- **One worker per job.** Jobs are claimed with `FOR UPDATE SKIP LOCKED`, so
  parallel workers never take the same job. A job stuck in `running` for 5
  minutes (crashed worker) is reclaimed.
- **One answer per job.** The write-back locks the job and only continues if
  it is still `running`. A completed job must reference its answer comment
  (CHECK constraint).

## How private content is protected

- GPT only reads a private post, or its comments, if the owner ticked *Allow
  GPT to read this private post* (`posts.gpt_consent`). Otherwise the editor
  disables GPT and the API refuses the mention (400 on `gptConsent`).
- Consent is checked three times: when the mention is saved, when the job is
  queued, and again under lock just before the answer is written. Making the
  post private or withdrawing consent while GPT is working cancels the job.
  The answer is discarded and never stored.
- Unpublished content (pending review or rejected) is never sent to OpenAI.
  The context is only the post, the mentioning comment and its parent, all
  of which must be published.
- A blank or refused answer is never saved. A flagged answer goes to the
  admin review queue instead of being shown.
- `GET /api/ai-mention-jobs?postId=` uses the same visibility rule as the post
  itself. A hidden post, or a block in either direction, returns 404.

## Checking it by hand

With `OPENAI_API_KEY` set and the worker running:

1. Write a post and type `@`. Pick GPT, read the disclosure, then publish.
2. Open the post. *GPT is thinking…* appears, and within a few seconds GPT's
   comment arrives with the AI badge.
3. Reply to a comment with a selected `@GPT`. The answer appears as a reply under it.
4. Type `@GPT` by hand without picking it. No job is created.

To inspect the jobs:

```sql
SELECT id, post_id, comment_id, source_version, status, attempts, response_comment_id, last_error
FROM ai_mention_jobs ORDER BY id DESC LIMIT 10;

-- GPT's answers and what they reply to
SELECT c.id, c.post_id, c.parent_comment_id, left(c.body, 60) AS body, c.moderation_status
FROM comments c JOIN users u ON u.id = c.user_id
WHERE u.account_type = 'ai' ORDER BY c.id DESC LIMIT 10;
```
