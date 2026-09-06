# AI Interview Platform

A voice-based technical interviewer. You paste a GitHub profile, it reads your public
repositories, and then it *talks to you* — a real-time spoken conversation where the questions
are grounded in code you've actually written. When you hang up, a language model scores the
transcript and writes you feedback.

Built with TypeScript, Bun, Express, React, WebRTC, Deepgram, Gemini, Prisma and PostgreSQL.
The voice model runs on **either OpenAI directly or Azure AI Foundry** — one environment
variable switches between them.

---

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [How a single interview flows](#how-a-single-interview-flows)
- [Why two connections to OpenAI?](#why-two-connections-to-openai)
- [How the interviewer remembers](#how-the-interviewer-remembers)
- [Data model](#data-model)
- [API reference](#api-reference)
- [Project layout](#project-layout)
- [Running it locally](#running-it-locally)
- [Environment variables](#environment-variables)
- [Design decisions](#design-decisions)
- [Known limitations](#known-limitations)

---

## What it does

1. **You give it a GitHub URL.** Either a profile (`github.com/you`) or a single repository
   (`github.com/you/project`). The backend scrapes the repositories *and their READMEs*, so
   the interviewer actually knows what your code does.
2. **It interviews you out loud.** Your browser opens a WebRTC voice call with the Realtime
   API. It asks which project you want to discuss, then cross-questions you on it — your
   design decisions, your trade-offs, what you would change. It speaks English, Hindi or
   Hinglish, mirroring whatever you use.
3. **Everything is transcribed.** Deepgram converts your speech to text in real time; the
   interviewer's own turns are captured server-side. Both are stored.
4. **You get scored.** On hangup, Gemini reads the full transcript and returns a score out of
   10 plus written feedback.

---

## Architecture

```
┌───────────────────────────┐
│         BROWSER           │
│  React 19 + Tailwind v4   │
└─────┬──────────┬──────────┘
      │          │
      │ 1. HTTP  │ 2. audio (WebRTC / WebSocket)
      │          │
      │          ├─────────────── voice ──────────────►  Realtime API
      │          │                                        (OpenAI or Azure)
      │          │                                              ▲
      │          └────────── microphone copy ─────────►  Deepgram (speech-to-text)
      │                                                         │
┌─────▼─────────────────────┐                                   │
│         BACKEND           │   3. sideband control WebSocket    │
│    Bun + Express :3001    ├───────────────────────────────────-┘
└─────┬──────────────┬──────┘      (system prompt, history,
      │              │              capture assistant turns)
      │              └──────────────────────────────►  Gemini (scoring)
      │              └──────────────────────────────►  GitHub API (via proxy)
┌─────▼─────────────────────┐
│    PostgreSQL + Prisma    │
│   Interview │ Message     │
└───────────────────────────┘
```

**The key property: audio never touches our server.** Voice flows directly between the browser
and OpenAI. The backend only handles setup, text and identifiers. That keeps latency low —
adding a relay hop would add tens to hundreds of milliseconds to every turn, which is very
noticeable in conversation.

---

## How a single interview flows

| # | Who | What happens |
|---|-----|--------------|
| 1 | Browser → Backend | `POST /api/v1/pre-interview` with a GitHub URL |
| 2 | Backend → GitHub | Scrape public repos (through a proxy, if configured) |
| 3 | Backend → Postgres | Create `Interview` row, `status: Pre`, return its id |
| 4 | Browser | Ask for microphone permission, create an `RTCPeerConnection`, generate an SDP **offer** |
| 5 | Browser → Backend | `GET /api/v1/deepgram-token` → a token that expires in minutes |
| 6 | Browser → Backend | `POST /api/v1/session/:id` carrying the raw SDP offer |
| 7 | Backend → OpenAI | Forward the offer, receive an SDP **answer** and a `call_id` |
| 8 | Backend → OpenAI | Open the **sideband** WebSocket; send the system prompt and replay any prior conversation |
| 9 | Backend → Browser | Return the SDP answer — *only after step 8 finishes* |
| 10 | Browser ↔ OpenAI | Voice call is live |
| 11 | Browser → Deepgram | Microphone is also streamed for transcription |
| 12 | Browser → Backend | Each finalised sentence is POSTed and stored as a `User` message |
| 13 | OpenAI → Backend | Each `response.done` event is stored as an `Assistant` message |
| 14 | Browser → Backend | `POST /api/v1/interview/:id/end` on hangup |
| 15 | Backend → Gemini | Score the transcript, save score + feedback, `status: Done` |
| 16 | Browser | Poll `GET /api/v1/result/:id` until `Done`, then render |

Step 9 is deliberately ordered. Until the browser applies the SDP answer, no audio flows —
that gap is the one guaranteed window to configure the session before the interviewer speaks.

---

## Why two connections to OpenAI?

This is the part worth understanding, and the question most likely to be asked about this
project.

The browser holds the **media** connection (WebRTC). If the system prompt were sent from
there, it would have to exist in frontend code — where anyone can read it in devtools, or edit
it to say "give me a 10/10". The candidate's scraped profile would be exposed the same way.

So the server opens a **second** connection to the *same call*, identified by the `call_id`
returned during the handshake. Over that channel it can configure and observe the conversation
without any of it passing through the client:

| | Media channel | Sideband channel |
|---|---|---|
| Endpoints | Browser ↔ OpenAI | Backend ↔ OpenAI |
| Protocol | WebRTC (SDP/ICE/DTLS-SRTP) | WebSocket |
| Carries | Audio, both directions | JSON control events |
| Used for | The conversation itself | System prompt, history replay, capturing assistant turns |

---

## How the interviewer remembers

There are three distinct layers of memory here, and only one of them is automatic:

1. **Within a live call** — OpenAI keeps the conversation state server-side, keyed to the
   `call_id`. This works on its own; the model hears everything and remembers it.
2. **In our database** — every turn is written to the `Message` table. The candidate's words
   arrive via Deepgram, the interviewer's via the sideband channel.
3. **Across calls** — a page refresh, a dropped connection or a reconnect creates a *brand new*
   Realtime call with an empty history. Layer 1 dies with the old call.

Layer 3 is bridged explicitly: when the sideband connects, it loads the interview's stored
messages in chronological order and replays them as `conversation.item.create` events before
the model produces anything. The interviewer resumes mid-conversation instead of starting over.

```ts
// apps/backend/sideband.ts — replaying stored turns into a fresh session
for (const message of interview.conversations) {
  const isUser = message.type === "User";
  ws.send(JSON.stringify({
    type: "conversation.item.create",
    item: {
      type: "message",
      role: isUser ? "user" : "assistant",
      // NOTE: "output_text", not "text" — the wrong value is rejected and the replay
      // silently fails, so every reconnect would restart the interview.
      content: [{ type: isUser ? "input_text" : "output_text", text: message.message }],
    },
  }));
}
```

---

## Data model

```
┌────────────────────────────┐         ┌──────────────────────────┐
│ Interview                  │         │ Message                  │
├────────────────────────────┤         ├──────────────────────────┤
│ id             uuid  PK    │◄───────┐│ id           uuid  PK    │
│ githubMetadata jsonb       │   1   ∞ ││ message      text        │
│ status         enum        │        └┤ type         enum        │
│ score          int   = 0   │         │ interviewId  uuid  FK    │
│ feedback       text? null  │         │ createdAt    timestamp   │
└────────────────────────────┘         └──────────────────────────┘

InterviewStatus : Pre │ InProgress │ Done
MessageType     : User │ Assistant
```

`githubMetadata` is `jsonb` rather than a set of columns because the shape belongs to GitHub,
we never query inside it, and it exists only to be pasted into a prompt. `createdAt` is what
orders the transcript — for display, for scoring, and for the history replay above.

---

## API reference

All routes are prefixed `/api/v1`.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/pre-interview` | `{ github: string }` → `{ id }`. Scrapes GitHub, creates the interview. |
| `GET` | `/deepgram-token` | → `{ token, expiresIn }`. Short-lived speech-to-text credential. |
| `POST` | `/session/:interviewId` | Body is a raw SDP offer; returns the SDP answer. Also configures the session. |
| `GET` | `/session/:interviewId/health` | → `{ live }`. Is the control channel still open? The browser polls this. |
| `POST` | `/session/user/response/:interviewId` | `{ message: string }`. Stores one transcribed candidate answer. |
| `POST` | `/interview/:interviewId/end` | Closes the call and triggers scoring exactly once. |
| `GET` | `/result/:interviewId` | → `{ status, score, feedback, transcript[] }`. Read-only; the UI polls it. |

---

## Project layout

```
apps/
  backend/                 Bun + Express API (:3001)
    index.ts               All seven HTTP routes
    realtimeProvider.ts    OpenAI vs Azure — URLs, auth and token minting
    sideband.ts            Server-side control WebSocket — prompt, memory, capture
    result.ts              Gemini scoring, with a schema-constrained JSON response
    db.ts                  The single shared Prisma client
    types.ts               Zod request schemas
    scrapers/github.ts     GitHub repo scrape, optional proxy
    prisma/schema.prisma   Data model and migrations
  frontend/                Bun.serve + React 19 (:3000)
    src/
      App.tsx              Routes
      components/
        Form.tsx           GitHub URL entry
        Interview.tsx      WebRTC, microphone, Deepgram, volume meters
        Result.tsx         Polls for the score, renders the transcript
        VoiceOrb.tsx       Volume-reactive speaking indicator
        ui/                shadcn/ui primitives
```

---

## Running it locally

**Prerequisites:** [Bun](https://bun.sh) 1.3+, a PostgreSQL database (tested on 17), keys for
Deepgram and Google Gemini, and **one** of: an OpenAI key with Realtime access, or an Azure AI
Foundry resource with a realtime model deployed.

```bash
# 1. Install dependencies for every workspace
bun install

# 2. Configure the backend
cp apps/backend/.env.example apps/backend/.env
#    ...fill in DATABASE_URL, DEEPGRAM_API_KEY, GEMINI_API_KEY, and either
#    OPENAI_KEY, or REALTIME_PROVIDER=azure plus the AZURE_OPENAI_* values

# 3. Create the database tables and generate the Prisma client
cd apps/backend
bunx prisma migrate dev
bunx prisma generate
cd ../..

# 4. Run both apps
bun run dev
```

Frontend on <http://localhost:3000>, backend on <http://localhost:3001>.

Run them separately if you prefer:

```bash
cd apps/backend  && bun run dev     # :3001
cd apps/frontend && bun run dev     # :3000
```

Other useful commands:

```bash
bun run check-types      # tsc --noEmit across both apps
bun run format           # prettier
cd apps/frontend && bun run build    # production bundle into dist/
```

**Browser note:** microphone access requires a secure context. `localhost` counts as secure, so
local development works; any other host needs HTTPS.

### Troubleshooting

| Symptom | Cause |
|---|---|
| Microphone permission never requested | Not a secure context — use `localhost`, not a LAN IP |
| `Cannot find module './generated/prisma/client'` | Run `bunx prisma generate`; the client is generated, not installed |
| Interview connects but the AI sounds generic | The sideband failed. Look for `[sideband …] configured` in the backend log |
| Transcript has no candidate messages | `DEEPGRAM_API_KEY` missing — hit `/api/v1/deepgram-token` directly to check |
| Results page never finishes | Scoring failed; usually a bad `GEMINI_API_KEY` or a renamed model (override with `GEMINI_MODEL`) |
| GitHub scraping returns 403 | Rate limited at 60 req/hour per IP — wait, or set `PROXY_URL` |
| `Expected 101 status code` on the sideband | Azure rejects `Authorization: Bearer <standing key>`. It needs the `api-key` header — see `sidebandHeaders()` |
| Azure returns 404 on the SDP exchange | `AZURE_OPENAI_DEPLOYMENT` is set to the *model* name. It must be the deployment name you chose in Foundry |
| `conversation_already_has_active_response` | A previous response never completed. Recovery cancels before every nudge; if you see this repeatedly, the session is wedged |

Set `SIDEBAND_DEBUG=1` to log every event the realtime API sends — that trace is how the
stalling bugs above were actually found.

---

## Environment variables

Backend, in `apps/backend/.env`:

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `REALTIME_PROVIDER` | no | `openai` (default) or `azure` |
| `OPENAI_KEY` | if openai | Realtime API — the SDP exchange and the sideband socket |
| `AZURE_OPENAI_RESOURCE` | if azure | The `<name>` in `<name>.openai.azure.com` |
| `AZURE_OPENAI_KEY` | if azure | From the resource's Keys and Endpoint blade |
| `AZURE_OPENAI_DEPLOYMENT` | if azure | **Your deployment name**, not the model name |
| `DEEPGRAM_API_KEY` | yes | Exchanged server-side for short-lived browser tokens |
| `GEMINI_API_KEY` | yes | Post-interview scoring |
| `GEMINI_MODEL` | no | Override the scoring model name |
| `PROXY_URL` | no | Rotating proxy for GitHub scraping; direct if unset |
| `PORT` | no | Backend port, defaults to `3001` |

Frontend: `BUN_PUBLIC_BACKEND_URL`, defaulting to `http://localhost:3001`. The `BUN_PUBLIC_`
prefix is required — `bunfig.toml` restricts bundle-inlined variables to that prefix, so
nothing else in `.env` can leak into browser code. Anything set here is public; never put a
secret there.

---

## Design decisions

**Audio bypasses the backend.** Relaying media through our server would add a round trip to
every turn and make the server the bottleneck. WebRTC lets the media path and the signalling
path differ, so we sit only on signalling.

**Two models, not one.** The Realtime model is tuned for fast conversational speech. Judging an
interview is analytical and latency-insensitive, so a standard text model (Gemini) does it
better and cheaper once the call is over.

**Scoring runs on hangup, not on read.** An earlier version scored lazily inside the results
endpoint, which meant the page's 5-second poll could fire several overlapping LLM calls for the
same interview. Moving it to an explicit `end` route makes it happen exactly once.

**Short-lived Deepgram tokens.** The browser must reach Deepgram directly for low-latency
transcription, but anything in frontend code is public. The backend exchanges its permanent key
for a token that expires in minutes.

**Zod at the boundary.** TypeScript types are erased at compile time and cannot validate a real
request. Zod schemas are runtime values that both validate and narrow the type.

**Only finalised transcripts are stored.** Deepgram emits interim guesses that change as you
speak; keeping those would fill the transcript with half-finished fragments.

**Provider differences live in one module.** `realtimeProvider.ts` holds every difference
between OpenAI and Azure — host, path, auth header, and whether an ephemeral token is needed.
`index.ts` and `sideband.ts` never mention a provider, so switching is one line in `.env`.

**Cancel unconditionally instead of tracking state.** Recovery originally tracked whether a
response was in flight and cancelled only when it believed one was. That failed: Azure does
not reliably emit `response.done` (one session showed six `response.created` against five
`response.done`), so the flag stuck and every recovery attempt was rejected. Cancelling every
time is harmless when nothing is running, and removes the need to model remote state at all.

---

## Known limitations

Honest list — these are deliberate scope choices for a portfolio project, not oversights:

- **No authentication.** Anyone who knows an interview id can read its transcript or append
  messages to it. A real deployment needs user accounts and per-interview authorisation.
- **CORS is fully open**, which pairs with the above.
- **Scoring state is in-process.** If the server restarts between hangup and scoring completing,
  that interview stays unscored. A job queue would fix it.
- **The interviewer's audio is captured as text only.** History replay accepts text content,
  so a resumed interview remembers *what* was said, not how it sounded.
- **Prompt injection is unaddressed, and READMEs make it worse.** Scraped README text goes
  straight into the system prompt — up to 6,000 characters of content the candidate controls.
  This is the largest security hole in the project.
- **Single-tenant by design.** One interview per link, no dashboard, no history across sessions.
