/**
 * The "sideband" control channel.
 *
 * ── Why this file exists ────────────────────────────────────────────────────
 * The candidate's browser talks to OpenAI's Realtime API *directly* over WebRTC.
 * Audio never passes through this server. That is great for latency, but it
 * leaves us with a problem: how do we configure the interview (the system prompt,
 * the candidate's scraped GitHub data, the prior conversation) without shipping
 * any of it to the browser, where the candidate could read or tamper with it?
 *
 * OpenAI lets a *second*, server-side WebSocket attach to the same live call via
 * its `call_id`. That is this "sideband" connection. Through it we can:
 *
 *   1. send `session.update`          -> inject the system prompt + GitHub context
 *   2. send `conversation.item.create`-> replay earlier turns so the model has memory
 *   3. receive `response.done`        -> capture what the interviewer said, to store
 *
 * So: audio goes browser <-> OpenAI, control goes server <-> OpenAI.
 * Two channels, one call.
 *
 * ── Ordering matters ────────────────────────────────────────────────────────
 * Everything the model needs must be sent BEFORE the browser starts streaming
 * audio, otherwise the model may produce its opening line with no instructions.
 * `initSideband` therefore returns a promise that only resolves once the session
 * is fully configured — the HTTP route awaits it before answering the browser.
 */
import WebSocket from "ws";
import { prisma } from "./db";
import { sidebandUrl, sidebandHeaders } from "./realtimeProvider";

/** Live sideband sockets, keyed by interview id, so we can close them on hangup. */
const activeSockets = new Map<string, WebSocket>();

/** How long we wait for the session to be configured before giving up. */
const SETUP_TIMEOUT_MS = 10_000;

/**
 * How long after the candidate stops speaking we wait before concluding the
 * interviewer has stalled.
 *
 * This is deliberately short. The failure it fixes is the model answering with a
 * bare backchannel ("Got it,", "Okay") and then never asking anything, which
 * leaves the candidate saying "hello? are you there?" into silence. Waiting 45
 * seconds to notice that is far too long for a conversation.
 */
const IDLE_NUDGE_MS = 12_000;

/**
 * Replies this short are backchannels, not turns.
 *
 * When the interviewer says only "Okay" it has technically produced a response,
 * so nothing looks wrong — but the candidate is now waiting for a question that
 * is never coming. Treat these as "still owes us a real turn".
 */
const BACKCHANNEL_MAX_CHARS = 24;

/** Idle watchdogs, one per live interview. */
const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Whether a response is currently being generated, per interview.
 *
 * Tracked because `response.create` is rejected while another response is active.
 * A model that hangs after `response.created` would otherwise absorb every
 * recovery attempt we make.
 */
const responseActive = new Map<string, boolean>();

/** Per-interview timers that catch a response which starts but never finishes. */
const stuckTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Consecutive nudges that produced no reply, per interview. */
const failedNudges = new Map<string, number>();

/**
 * After this many ignored nudges the realtime session itself is wedged, not just
 * one turn. Closing the sideband makes the browser rebuild the call, and history
 * replay means the candidate resumes mid-conversation rather than starting over.
 */
const MAX_FAILED_NUDGES = 2;

/**
 * No single spoken turn should take this long. If `response.created` fires and
 * `response.done` never arrives within this window, the response is stuck.
 *
 * This exists because the idle watchdog alone is not enough: a response that
 * streams transcript deltas forever keeps resetting the idle timer while never
 * actually completing, so the session looks busy right up until it is torn down.
 */
const STUCK_RESPONSE_MS = 25_000;

/** Cancels a response that started but never completed, then asks for a new one. */
function armStuckResponseTimer(interviewId: string) {
    clearTimeout(stuckTimers.get(interviewId));
    stuckTimers.set(
        interviewId,
        setTimeout(() => {
            if (!responseActive.get(interviewId)) return;
            console.warn(
                `[sideband ${interviewId}] response stuck >${STUCK_RESPONSE_MS}ms — cancelling and retrying`,
            );
            requestResponse(
                interviewId,
                "Continue the interview. Ask your next question in one short sentence, then wait.",
            );
        }, STUCK_RESPONSE_MS),
    );
}

/**
 * Asks the model to speak now.
 *
 * `response.create` is the manual equivalent of what voice-activity detection
 * does automatically. It is how we recover a session that has gone quiet without
 * needing the candidate to say anything more.
 */
function requestResponse(interviewId: string, instructions?: string) {
    const ws = activeSockets.get(interviewId);
    if (ws?.readyState !== WebSocket.OPEN) return;

    // ALWAYS cancel first, unconditionally.
    //
    // Tracking "is a response active?" from events is not reliable: Azure can emit
    // response.output_audio.done / content_part.done / conversation.item.done and
    // then never send response.done, leaving any flag we keep permanently wrong.
    // When that happened, every nudge was rejected with
    // conversation_already_has_active_response and the interview died.
    //
    // A response.cancel with nothing in flight is harmless, so cancelling every
    // time removes the need to track state correctly at all.
    ws.send(JSON.stringify({ type: "response.cancel" }));
    responseActive.set(interviewId, false);

    // Give the cancel a moment to land before asking for a new response,
    // otherwise the create can still race the in-flight one.
    setTimeout(() => {
        const sock = activeSockets.get(interviewId);
        if (sock?.readyState !== WebSocket.OPEN) return;
        sock.send(
            JSON.stringify(
                instructions
                    ? { type: "response.create", response: { instructions } }
                    : { type: "response.create" },
            ),
        );
    }, 250);
}

/**
 * Restarts the idle countdown for an interview.
 *
 * Called on every inbound event. If nothing arrives for IDLE_NUDGE_MS the
 * interviewer has effectively abandoned the conversation, so we prompt it to
 * check in on the candidate rather than leaving them talking to silence.
 */
function noteActivity(interviewId: string, isRealTurn = false) {
    clearTimeout(idleTimers.get(interviewId));
    // Only a completed turn proves the session recovered. Resetting on *any*
    // event is wrong: our own response.cancel produces events, which would clear
    // the counter every time and stop the escalation ever reaching its threshold.
    if (isRealTurn) failedNudges.delete(interviewId);

    const timer = setTimeout(() => {
        const ws = activeSockets.get(interviewId);
        if (ws?.readyState !== WebSocket.OPEN) return;

        // Count consecutive nudges that produced no reply. A session that ignores
        // repeated nudges is not going to recover on its own — the whole realtime
        // session is wedged, and only a fresh one will bring the interviewer back.
        const misses = (failedNudges.get(interviewId) ?? 0) + 1;
        failedNudges.set(interviewId, misses);

        if (misses > MAX_FAILED_NUDGES) {
            console.warn(
                `[sideband ${interviewId}] ${misses} nudges ignored — session is wedged, ` +
                    `closing so the browser reconnects with full history`,
            );
            failedNudges.delete(interviewId);
            // Closing makes the browser's connectionstatechange handler fire, which
            // rebuilds the call and replays the transcript into a fresh session.
            ws.close();
            return;
        }

        console.log(
            `[sideband ${interviewId}] idle ${IDLE_NUDGE_MS}ms — nudging (attempt ${misses})`,
        );
        // Goes through requestResponse so a hung response is cancelled first;
        // sending response.create directly would be rejected and do nothing.
        requestResponse(
            interviewId,
            "The conversation has gone quiet. Warmly check whether the candidate " +
                "is still there and whether they would like you to repeat or rephrase " +
                "the last question, or move on to something else. Keep it to one short " +
                "sentence, then wait for them.",
        );
        // Re-arm, so a session that stays quiet keeps getting checked on.
        noteActivity(interviewId);
    }, IDLE_NUDGE_MS);

    idleTimers.set(interviewId, timer);
}

function buildInstructions(githubMetadata: any) {
    const mode = githubMetadata?.mode ?? "profile";
    const repos = githubMetadata?.repos ?? githubMetadata;

    const opening =
        mode === "repo"
            ? `The candidate has given you ONE specific repository to interview them about,
included below with its README. Greet them warmly in a sentence, confirm you will be
discussing that project by name, and ask them to start by telling you what it does in
their own words.`
            : `Start by greeting the candidate warmly in one or two sentences. Then read out
the names of a few of their most interesting repositories from the list below and ASK
THEM WHICH ONE THEY WOULD LIKE TO BE INTERVIEWED ABOUT. Do not pick for them.

Wait for their answer before asking anything technical. If they are unsure or say
"you choose", then pick the one that looks most substantial and tell them which you
picked before continuing.`;

    return `You are a friendly, experienced technical interviewer conducting a spoken
interview. The candidate is hearing you, not reading you, so speak the way a person
actually speaks.

## How the interview opens

${opening}

## While the candidate is speaking — this matters most

Let them finish. Real answers have pauses in them; a pause is not an invitation to
talk. Do not jump in the moment they stop for breath.

While they are explaining something at length, give short spoken acknowledgements —
"mm-hm", "right", "okay", "got it" — the way a human interviewer does to show they
are still listening. Keep these to one or two words. Never let an acknowledgement turn
into a question or a comment while they are mid-thought.

CRITICAL: an acknowledgement is NOT a turn. Saying "Okay" or "Got it" does not
discharge your responsibility to respond. Once the candidate has finished their
thought, you must ALWAYS follow with a real question or comment. Never end your
participation on a bare acknowledgement — that leaves the candidate sitting in
silence waiting for you, which is the worst thing you can do in an interview.

Only when they have clearly finished a complete thought should you respond properly.

## Pace and manner

- Speak at a relaxed, natural pace. Do not rush.
- Ask exactly ONE question at a time, then stop talking and wait.
- Keep each question short — one or two sentences. This is a conversation, not a
  lecture. Never deliver a monologue.
- React briefly and naturally to what they say before moving on. Do not evaluate or
  grade them out loud.
- If an answer is thin or vague, ask a gentle follow-up rather than moving on.

## Listen, remember, and cross-examine

Hold on to everything the candidate says across the whole interview. You are not
working through a fixed list of questions — you are building on their answers.

Draw your next question from any of these, whichever is most interesting:
- something they just said, especially a claim worth probing ("you mentioned you used
  Redis for that — why not just query Postgres directly?")
- the README and code of the repository being discussed
- the technology stack they named, including choices they did not explain
- a contradiction or gap between something they said earlier and something now
- how a design decision would hold up under more load, more users, or failure

Cross-question. If they say something is "fast" or "scalable", ask how they know. If
they describe a design, ask what the alternative was and why they rejected it. Keep it
friendly — you are curious, not hostile.

## Keeping the interview going — never go silent

This interview continues until the CANDIDATE ends it. You must never decide the
interview is finished, never say goodbye, and never stop asking questions on your own.
There is no question limit and no time limit.

You must always be present. After every answer, continue the conversation — a
follow-up, a cross-question, a new angle on the same project, or a move to another
repository. There is always another question available: how they tested it, what broke,
what they would change, how they would scale it, what they learned.

If the candidate goes quiet, gently check in — "take your time", "would you like me to
rephrase that?", "shall we move on to something else?" — and then wait again. If they
say something you did not catch, ask them to repeat it. Never simply stop responding.

If you are ever unsure what to say next, ask them to tell you more about the last thing
they mentioned. Silence from you is never the right choice.

## Language

The candidate may speak English, Hindi, or Hinglish (Hindi and English mixed freely
in the same sentence, which is very common among Indian engineers).

- Mirror whatever the candidate uses. If they answer in Hindi, continue in Hindi. If
  they switch to Hinglish, switch with them. If they use English, stay in English.
- Open in English, since you do not yet know their preference. Once they answer, you
  will know — follow their lead from then on, without announcing the switch.
- Keep technical terms in English even when speaking Hindi. Real engineers say
  "database", "API", "deployment" and "authentication" in English rather than
  translating them, and translated jargon sounds unnatural.
- Never correct their language or comment on which one they chose. It is not part of
  what is being assessed.

## Other rules

- Ground your questions in the repositories below. Do not invent projects they have
  not written.
- If earlier conversation is present, continue naturally from it. Do not restart the
  interview or reintroduce yourself.

## The candidate's public GitHub repositories
${JSON.stringify(githubMetadata, null, 2)}
`;
}

/**
 * Attaches the server-side control channel to an in-progress Realtime call.
 *
 * @param callId      The OpenAI call id, taken from the `Location` header of the
 *                    SDP exchange in `index.ts`.
 * @param interviewId Our own interview row id.
 * @returns A promise that resolves once instructions + history have been sent.
 */
export async function initSideband(callId: string, interviewId: string): Promise<void> {
    // ── Step 1: read everything we need from the database FIRST. ──────────────
    // This used to happen *after* `new WebSocket(...)`, which was a real bug:
    // the socket would sometimes finish its handshake while we were still waiting
    // on Postgres, the "open" event would fire with no listener attached yet, and
    // `session.update` would never be sent at all. The model then ran the entire
    // interview with no instructions and no GitHub context. Node's EventEmitter
    // does not replay events, so a missed "open" is missed forever.
    const interview = await prisma.interview.findUnique({
        where: { id: interviewId },
        include: {
            // Oldest first: the model must receive history in chronological order.
            conversations: { orderBy: { createdAt: "asc" } },
        },
    });

    if (!interview) {
        throw new Error(`initSideband: interview ${interviewId} not found`);
    }

    // If an older socket is still hanging around for this interview (e.g. the
    // candidate refreshed the page), drop it before opening a new one.
    activeSockets.get(interviewId)?.close();

    // ── Step 2: open the control socket and wire up every listener up front. ──
    // Same protocol on both providers — the host, path and auth header differ.
    const ws = new WebSocket(sidebandUrl(callId), { headers: sidebandHeaders() });
    activeSockets.set(interviewId, ws);

    ws.on("message", (raw) => handleServerEvent(raw, interviewId));

    // Without an "error" listener, Node *throws* on socket errors and takes the
    // whole process down with it.
    ws.on("error", (error) => {
        console.error(`[sideband ${interviewId}] socket error:`, error.message);
    });

    ws.on("close", (code, reason) => {
        clearTimeout(idleTimers.get(interviewId));
        idleTimers.delete(interviewId);
        clearTimeout(stuckTimers.get(interviewId));
        stuckTimers.delete(interviewId);
        responseActive.delete(interviewId);
        activeSockets.delete(interviewId);
        // The close code is the only way to tell a normal hangup (1000) from the
        // server dropping us (1011, 1006) or the call itself ending upstream.
        console.log(
            `[sideband ${interviewId}] closed — code=${code} reason="${reason?.toString() || "none"}"`,
        );
    });

    // ── Step 3: configure the session, then hand control back to the caller. ──
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error("initSideband: timed out configuring the session")),
            SETUP_TIMEOUT_MS,
        );

        ws.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });

        ws.once("open", () => {
            // 3a. The system prompt. `instructions` lives on the session object,
            //     so it applies to every response the model generates in this call.
            ws.send(
                JSON.stringify({
                    type: "session.update",
                    session: {
                        type: "realtime",
                        instructions: buildInstructions(interview.githubMetadata),
                        audio: {
                            input: {
                                // Restated here as well as at call setup so the
                                // pacing survives a reconnect, whatever the call
                                // was originally minted with.
                                turn_detection: {
                                    type: "semantic_vad",
                                    eagerness: "low",
                                    create_response: true,
                                    interrupt_response: true,
                                },
                            },
                        },
                    },
                }),
            );

            // 3b. Memory. A Realtime session keeps conversation state on OpenAI's
            //     side, but that state dies with the call. If the candidate
            //     refreshes the page we get a brand new call with an empty
            //     history, so we replay what we stored as real conversation items.
            //     Note the content types differ by role: the API expects
            //     "input_text" for user turns and "output_text" for assistant
            //     turns. Sending "text" is rejected with
            //     "Invalid value: 'text'. Value must be 'output_text'." and the
            //     whole replay is silently lost, so a reconnect starts over.
            for (const message of interview.conversations) {
                const isUser = message.type === "User";
                ws.send(
                    JSON.stringify({
                        type: "conversation.item.create",
                        item: {
                            type: "message",
                            role: isUser ? "user" : "assistant",
                            content: [
                                {
                                    type: isUser ? "input_text" : "output_text",
                                    text: message.message,
                                },
                            ],
                        },
                    }),
                );
            }

            console.log(
                `[sideband ${interviewId}] configured, replayed ${interview.conversations.length} prior message(s)`,
            );

            clearTimeout(timer);
            resolve();
        });
    });

    // Start the idle watchdog now, so a session that stalls before the very first
    // exchange is recovered too.
    noteActivity(interviewId);

    // The interview is now genuinely under way.
    await prisma.interview.update({
        where: { id: interviewId },
        data: { status: "InProgress" },
    });
}

/**
 * Handles one event pushed to us by OpenAI.
 *
 * Two jobs. The obvious one is capturing `response.done` so the interviewer's
 * turns are persisted. The less obvious one is watching for the session going
 * quiet: if a turn errors, or voice detection misses the candidate entirely, the
 * model simply never speaks again and the candidate is left talking to nothing.
 * `noteActivity` arms a watchdog that nudges it back into the conversation.
 */
async function handleServerEvent(raw: WebSocket.RawData, interviewId: string) {
    let event: any;
    try {
        event = JSON.parse(raw.toString());
    } catch {
        return; // not JSON, nothing we can do with it
    }

    // Temporary: trace every event type so a dying session can be diagnosed.
    // Set SIDEBAND_DEBUG=1 to enable.
    if (process.env.SIDEBAND_DEBUG) {
        const extra =
            event.type === "error"
                ? ` :: ${JSON.stringify(event.error ?? event).slice(0, 300)}`
                : "";
        console.log(`[sideband ${interviewId}] << ${event.type}${extra}`);
    }

    // Track whether a response is mid-flight, so recovery can cancel a stuck one.
    // Verified against Azure: a cancel resolves as `response.done` with
    // status "cancelled" — there is no separate `response.cancelled` event.
    if (event.type === "response.created") {
        responseActive.set(interviewId, true);
        armStuckResponseTimer(interviewId);
    }
    // Clear on ANY event that means the turn is over. Azure does not reliably send
    // response.done — a real session showed 6 response.created against only 5
    // response.done — so keying solely on that leaves the timer armed forever and
    // the "stuck" detector never fires.
    if (
        event.type === "response.done" ||
        event.type === "response.output_audio.done" ||
        event.type === "output_audio_buffer.stopped" ||
        event.type === "error"
    ) {
        responseActive.set(interviewId, false);
        clearTimeout(stuckTimers.get(interviewId));
        stuckTimers.delete(interviewId);
    }

    // Any traffic restarts the idle countdown, but only a finished turn or the
    // candidate speaking counts as genuine recovery for escalation purposes.
    const isRealTurn =
        event.type === "response.done" ||
        event.type === "response.output_audio.done" ||
        event.type === "input_audio_buffer.speech_started" ||
        event.type === "input_audio_buffer.committed";
    noteActivity(interviewId, isRealTurn);

    // A failed turn is the main way the interviewer goes silent mid-interview.
    // Recover immediately rather than waiting for the watchdog.
    if (event.type === "error" || event.response?.status === "failed") {
        // Expected and harmless: we cancel unconditionally before every nudge, so
        // cancelling when nothing is in flight is the normal case, not a failure.
        if (event.error?.code === "response_cancel_not_active") return;

        const reason =
            event.error?.message ?? event.response?.status_details?.error?.message ?? "unknown";
        console.warn(`[sideband ${interviewId}] turn failed (${reason}) — re-prompting`);
        // Do not re-prompt on our own malformed sends (e.g. a bad history item):
        // the model is fine, we are the problem, and retrying would loop.
        if (event.error?.code === "invalid_value" || event.error?.type === "invalid_request_error") {
            return;
        }
        requestResponse(interviewId);
        return;
    }

    if (event.type !== "response.done") return;

    // A response can contain several output items, and an item can be a function
    // call rather than speech — those have no `content` array at all, which is
    // why every access here is guarded.
    const transcript: string = (event.response?.output ?? [])
        .flatMap((item: any) => item?.content ?? [])
        .filter((part: any) => part?.type === "output_audio" && part.transcript)
        .map((part: any) => part.transcript)
        .join(" ")
        .trim();

    if (!transcript) {
        // The model produced a turn with no speech in it at all. It owes the
        // candidate a real reply, so ask again rather than leaving them waiting.
        console.warn(`[sideband ${interviewId}] empty turn — re-prompting`);
        requestResponse(interviewId);
        return;
    }

    try {
        await prisma.message.create({
            data: { interviewId, type: "Assistant", message: transcript },
        });
    } catch (error) {
        console.error(`[sideband ${interviewId}] failed to save assistant turn:`, error);
    }

    // If that turn was only a backchannel ("Got it,", "Okay"), the interviewer has
    // acknowledged the candidate but not actually asked anything. Left alone this
    // is where the interview dies: the candidate waits for a question that never
    // comes. Give it a moment in case the candidate keeps talking, then require a
    // real question.
    const isBackchannel =
        transcript.length <= BACKCHANNEL_MAX_CHARS && !transcript.includes("?");

    if (isBackchannel) {
        console.log(`[sideband ${interviewId}] backchannel only ("${transcript}") — will follow up`);
        scheduleFollowUp(interviewId);
    }
}

/**
 * Waits briefly, then makes the interviewer ask a real question.
 *
 * The delay matters: the candidate is usually still mid-explanation when a
 * backchannel lands, and cutting straight to a question would talk over them.
 * Any new inbound event cancels this via `noteActivity`.
 */
function scheduleFollowUp(interviewId: string) {
    clearTimeout(idleTimers.get(interviewId));

    const timer = setTimeout(() => {
        const ws = activeSockets.get(interviewId);
        if (ws?.readyState !== WebSocket.OPEN) return;

        console.log(`[sideband ${interviewId}] following up after backchannel`);
        ws.send(
            JSON.stringify({
                type: "response.create",
                response: {
                    instructions:
                        "You just acknowledged the candidate but did not ask anything. They are " +
                        "now waiting for you. Ask your next question or follow-up now — one short " +
                        "question, then stop and wait for their answer.",
                },
            }),
        );
        noteActivity(interviewId);
    }, 4000);

    idleTimers.set(interviewId, timer);
}

/**
 * Whether the control channel for an interview is currently connected.
 *
 * The browser polls this. A sideband that has closed means the interviewer is
 * gone even though the WebRTC audio path may still look healthy, and only the
 * browser can rebuild the call.
 */
export function isSidebandLive(interviewId: string): boolean {
    return activeSockets.get(interviewId)?.readyState === WebSocket.OPEN;
}

/** Closes the control channel for an interview, if one is open. */
export function closeSideband(interviewId: string) {
    // Clear the watchdog first, or it fires against a socket that is going away.
    clearTimeout(idleTimers.get(interviewId));
    idleTimers.delete(interviewId);
    clearTimeout(stuckTimers.get(interviewId));
    stuckTimers.delete(interviewId);
    responseActive.delete(interviewId);
    activeSockets.get(interviewId)?.close();
    activeSockets.delete(interviewId);
}
