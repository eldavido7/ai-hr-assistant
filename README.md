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
Vector and backfill active WhatsApp conversation memory. Run these commands
after configuring the environment:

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

The WhatsApp webhook sends staff escalations with the approved `escalation_alert`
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
user-facing reply is sent as a service message within the 24-hour customer
service window opened by the user's inbound message. A successful template
send is followed by a confirmation to the user; if sending the alert fails,
the user is told to contact the ACF team directly instead.

To test escalation, send a question that is clearly about an ACF programme or
service but whose answer is absent from the uploaded documents. An unrelated
question should not escalate. Escalation classification is performed by the
answer model, so exact phrasing can affect the result.

### WhatsApp conversation sessions

WhatsApp text messages and replies are stored by conversation session. A
session expires lazily after 30 minutes without an incoming message. Users can
end the active session by sending `bye`, `goodbye`, `end`, `end conversation`,
`end session`, `start over`, or `restart` as a standalone message. The command
is stored and confirmed without sending it to the AI. A later message starts
a new session. Duplicate Meta message IDs are ignored to prevent duplicate
answers.

WhatsApp uses the same configured Upstash Vector index as document retrieval,
but stores conversation exchanges in a separate namespace. The last six
completed messages, capped at 500 characters each, are kept as recent context,
and up to four relevant older
user/assistant exchanges are retrieved by semantic similarity within the
current session only. Each stored exchange is capped at 800 characters per
message. A 1,200-character rolling session summary is updated by the normal
answer-generation call. Summary and conversation history help resolve
references, but factual ACF answers remain grounded in retrieved knowledge-base
documents. Completed exchanges are indexed once; the reindex command also
backfills up to 500 unindexed exchanges from active sessions per run. Ended and
expired sessions are not backfilled or retrieved.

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
