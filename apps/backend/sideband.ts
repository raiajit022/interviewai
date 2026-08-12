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

/** Live sideband sockets, keyed by interview id, so we can close them on hangup. */
const activeSockets = new Map<string, WebSocket>();

/** How long we wait for the session to be configured before giving up. */
const SETUP_TIMEOUT_MS = 10_000;

function buildInstructions(githubMetadata: unknown) {
    return `You are a technical interviewer. Interview this candidate about their
computer science knowledge and the projects they have actually built.

Guidelines:
- Ask 2-3 questions, grounded in the repositories listed below.
- Ask one question at a time and let the candidate finish before responding.
- Speak English only.
- If earlier conversation is present, continue naturally from it. Do not restart
  the interview or reintroduce yourself.

Here is the candidate's public GitHub activity, which tells you roughly what they
work on:

## GitHub metadata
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
    const ws = new WebSocket(`wss://api.openai.com/v1/realtime?call_id=${callId}`, {
        headers: { Authorization: `Bearer ${process.env.OPENAI_KEY}` },
    });
    activeSockets.set(interviewId, ws);

    ws.on("message", (raw) => handleServerEvent(raw, interviewId));

    // Without an "error" listener, Node *throws* on socket errors and takes the
    // whole process down with it.
    ws.on("error", (error) => {
        console.error(`[sideband ${interviewId}] socket error:`, error.message);
    });

    ws.on("close", () => {
        activeSockets.delete(interviewId);
        console.log(`[sideband ${interviewId}] closed`);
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
                    },
                }),
            );

            // 3b. Memory. A Realtime session keeps conversation state on OpenAI's
            //     side, but that state dies with the call. If the candidate
            //     refreshes the page we get a brand new call with an empty
            //     history, so we replay what we stored as real conversation items.
            //     Note the content types differ by role: the API expects
            //     "input_text" for user turns and "text" for assistant turns.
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
                                    type: isUser ? "input_text" : "text",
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

    // The interview is now genuinely under way.
    await prisma.interview.update({
        where: { id: interviewId },
        data: { status: "InProgress" },
    });
}

/**
 * Handles one event pushed to us by OpenAI.
 *
 * We only care about `response.done`, which fires when the interviewer has
 * finished producing a turn. We pull the transcript of the spoken audio out of
 * it and persist it, so the interview has a written record even though the audio
 * itself never touched this server.
 */
async function handleServerEvent(raw: WebSocket.RawData, interviewId: string) {
    let event: any;
    try {
        event = JSON.parse(raw.toString());
    } catch {
        return; // not JSON, nothing we can do with it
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

    if (!transcript) return;

    try {
        await prisma.message.create({
            data: { interviewId, type: "Assistant", message: transcript },
        });
    } catch (error) {
        console.error(`[sideband ${interviewId}] failed to save assistant turn:`, error);
    }
}

/** Closes the control channel for an interview, if one is open. */
export function closeSideband(interviewId: string) {
    activeSockets.get(interviewId)?.close();
    activeSockets.delete(interviewId);
}
