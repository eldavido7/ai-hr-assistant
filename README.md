## HR knowledge-base search

The RAG pipeline stores overlapping text chunks in PostgreSQL, uses PostgreSQL
full-text search and Upstash Vector semantic search together, then sends the
best matching context to DeepSeek. Upstash Vector generates embeddings for
uploaded text using the embedding model configured on the index; a separate
OpenAI API key is not needed.

### Required configuration

- `DATABASE_URL`: PostgreSQL connection string.
- `DEEPSEEK_API_KEY`: DeepSeek chat API key for answer generation.
- `UPSTASH_VECTOR_REST_URL` and `UPSTASH_VECTOR_REST_TOKEN`: credentials for
  an Upstash Vector index configured with the `openai/text-embedding-3-small`
  embedding model and cosine distance.

To cache repeated answers, also configure
`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Caching is skipped
when these Redis variables are absent. Cache keys include a database corpus
version, so document updates naturally use a fresh cache.

### Database and existing documents

Push the Prisma schema to PostgreSQL, then index existing documents in Upstash
Vector and backfill active conversation memory. Run these commands after
configuring the environment:

```bash
npx prisma db push
npm run rag:reindex
```

The reindex command may be run again safely after a failed or partial indexing
run. New PDF uploads are chunked and indexed automatically. Deleting documents
also removes their vectors. PostgreSQL full-text search is applied to the
indexed chunks rather than loading and scoring every document in application
memory.

### Answer scope and escalation

Each question is classified in the answer-generation call as answerable from
retrieved organisation information, out of scope, or organisation-related but not sufficiently
answered by the available information. Out-of-scope questions receive a brief
scope explanation and do not request escalation. Organisation-related questions without
sufficient evidence request escalation. Currently, only the WhatsApp webhook
forwards those questions, and it sends them to the single
`WHATSAPP_ESCALATION_NUMBER`; web and Telegram responses do not forward them.

### WhatsApp escalation template

The WhatsApp webhook sends staff escalations with the approved `escalation`
template in English (`en`). Create and get approval for a body matching this
layout in WhatsApp Manager:

```text
Escalation alert
Name: {{1}}
Phone: {{2}}
Summary: {{3}}
Message: {{4}}
```

The webhook normalizes whitespace in all four parameters, limits the user's
message to 650 characters, and checks that the rendered body stays within
Meta's 1,024-character limit. The escalation recipient must be configured in
`WHATSAPP_ESCALATION_NUMBER` and opted in to receive WhatsApp messages. The
template is sent by its approved template **name**, not its numeric Meta
template ID. The default name is `escalation`; if the approved template
has a different name, set `WHATSAPP_ESCALATION_TEMPLATE_NAME` to that exact
name in production. The user-facing response says follow-up was requested only
after the template send succeeds. The user-facing reply is sent as a service
message within the 24-hour customer
service window opened by the user's inbound message. A successful template
send is followed by a confirmation to the user; if sending the alert fails,
the user is told to contact the ACF team directly instead.

To test escalation, send a question that is clearly about an ACF programme or
service but whose answer is absent from the uploaded documents. An unrelated
question should not escalate. Escalation classification is performed by the
answer model, so exact phrasing can affect the result.

### Channel-independent conversations

WhatsApp and Telegram use the same persistent conversation service and remain
separate identities. WhatsApp sessions default to a lazy 30-minute inactivity
timeout, configurable with `WHATSAPP_SESSION_TIMEOUT_MINUTES`. Telegram
sessions use the independently configurable `TELEGRAM_SESSION_TIMEOUT_MINUTES`
(also 30 minutes by default). The configured timeout is stored on newly
created sessions. Private Telegram sessions are keyed by both the chat and
sender IDs, so people in a group do not share memory. Duplicate provider update
IDs are ignored.

Users can end a session with `bye`, `goodbye`, `end`, `end conversation`,
`end session`, `start over`, or `restart`; Telegram also accepts `/end`,
`/stop`, `/new`, and `/restart`. Telegram `/start` explicitly begins a new
session. The commands are stored and confirmed without being sent to the AI.
Starting a new session never reuses prior-session context.

The shared memory service retains six recent completed messages (up to 500
characters each), retrieves up to four semantically relevant older exchanges
from the current session, and maintains a 1,200-character rolling summary in
the normal answer-generation call. Exchanges are indexed idempotently in a
separate namespace on the existing Upstash Vector index. Memory and summary
provide reference resolution only; factual ACF answers remain grounded in
retrieved knowledge-base documents. The reindex command backfills up to 500
unindexed exchanges from active sessions per run. Ended and expired sessions
cannot contribute to a new session's context.
The application timeout does not change WhatsApp's separate 24-hour customer
service window.

Owner-scoped persistent conversation services are available in
`lib/owned-conversations.ts` for future authenticated web/mobile callers. They
support creating/listing/resuming/ending threads, retrieving history and
metadata, and sending idempotent messages. Web/mobile threads do not expire
after inactivity. No public conversation API routes are exposed until an
authentication provider is selected; callers must pass the verified user's
subject from their authentication layer, and the service checks ownership.

After adding the session-memory fields, update the existing database and
regenerate the Prisma client before deploying:

```bash
npx prisma db push
npx prisma generate
npm run rag:reindex
```

## Run locally

```bash
npm run dev
```

# or

yarn dev

# or

pnpm dev

# or

bun dev

```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.
```
