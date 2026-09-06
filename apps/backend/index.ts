/**
 * Backend HTTP API.
 *
 * Five routes, in the order a single interview uses them:
 *
 *   POST /api/v1/pre-interview                  create the interview, scrape GitHub
 *   GET  /api/v1/deepgram-token                 mint a short-lived speech-to-text token
 *   POST /api/v1/session/:interviewId           WebRTC handshake with OpenAI
 *   POST /api/v1/session/user/response/:id      store one transcribed candidate answer
 *   POST /api/v1/interview/:interviewId/end     end the call and score the interview
 *   GET  /api/v1/result/:interviewId            read the score, feedback and transcript
 *
 * Note what is NOT here: audio. The browser streams voice straight to OpenAI and
 * straight to Deepgram. This server only ever handles text, ids and setup.
 */
import express from "express";
import cors from "cors";
import { PreInterviewBody } from "./types";
import { scrapeGithub } from "./scrapers/github";
import { prisma } from "./db";
import { initSideband, closeSideband, isSidebandLive } from "./sideband";
import { calculateResult } from "./result";
import {
    PROVIDER,
    REALTIME_MODEL,
    callsUrl,
    getSdpAuthToken,
    buildSdpRequest,
    assertConfigured,
} from "./realtimeProvider";

const app = express();
const PORT = Number(process.env.PORT ?? 3001);

app.use(cors());
app.use(express.json());
// The WebRTC handshake below sends a raw SDP document, not JSON. Without this,
// Express would leave `req.body` empty for those requests.
app.use(express.text({ type: ["application/sdp", "text/plain"] }));

/* ────────────────────────────────────────────────────────────────────────────
 * 1. Create an interview
 *
 * Takes a GitHub profile URL, scrapes the user's public repositories, and stores
 * them on a new interview row. That scraped data becomes the interviewer's
 * context, so the questions are about work the candidate has actually done.
 * ──────────────────────────────────────────────────────────────────────────── */
app.post("/api/v1/pre-interview", async (req, res) => {
    const parsed = PreInterviewBody.safeParse(req.body);

    if (!parsed.success) {
        res.status(400).json({ message: "Expected a body of { github: string }" });
        return;
    }

    // Accept "https://github.com/name", "github.com/name/" and bare "name".
    try {
        // Accepts a profile URL, a full repository URL, or a bare username.
        const githubData = await scrapeGithub(parsed.data.github);

        const interview = await prisma.interview.create({
            data: {
                // `githubMetadata` is a JSONB column, so Prisma stores the object
                // directly. Passing JSON.stringify(...) here would double-encode it
                // into a JSON *string* inside the JSON column.
                githubMetadata: githubData,
                status: "Pre",
            },
        });

        res.json({ id: interview.id });
    } catch (error) {
        console.error("pre-interview failed:", error);
        res.status(502).json({ message: "Could not read that GitHub profile" });
    }
});

/* ────────────────────────────────────────────────────────────────────────────
 * 2. Mint a short-lived Deepgram token
 *
 * The browser needs to talk to Deepgram directly to transcribe the candidate in
 * real time, but our Deepgram API key must never reach the browser — anything in
 * frontend code is readable by anyone who opens devtools. Deepgram's auth grant
 * endpoint solves this: we exchange our permanent key for a JWT that expires in
 * seconds, and hand only that to the browser.
 * ──────────────────────────────────────────────────────────────────────────── */
app.get("/api/v1/deepgram-token", async (_req, res) => {
    if (!process.env.DEEPGRAM_API_KEY) {
        res.status(500).json({ message: "DEEPGRAM_API_KEY is not configured" });
        return;
    }

    try {
        const response = await fetch("https://api.deepgram.com/v1/auth/grant", {
            method: "POST",
            headers: {
                Authorization: `Token ${process.env.DEEPGRAM_API_KEY}`,
                "Content-Type": "application/json",
            },
            // Default TTL is 30s; an interview takes longer than that to set up,
            // so we ask for a slightly longer window.
            body: JSON.stringify({ ttl_seconds: 300 }),
        });

        if (!response.ok) {
            throw new Error(`Deepgram returned ${response.status}`);
        }

        const { access_token, expires_in } = await response.json();
        res.json({ token: access_token, expiresIn: expires_in });
    } catch (error) {
        console.error("deepgram token failed:", error);
        res.status(502).json({ message: "Could not obtain a speech-to-text token" });
    }
});

/* ────────────────────────────────────────────────────────────────────────────
 * 3. WebRTC handshake
 *
 * The browser has created an SDP "offer" describing the audio it wants to send.
 * We forward that offer to OpenAI, get an SDP "answer" back, and return it. Once
 * the browser applies the answer, audio flows browser <-> OpenAI directly.
 *
 * We act as the signalling middleman purely so the OpenAI API key stays server-side.
 * ──────────────────────────────────────────────────────────────────────────── */
app.post("/api/v1/session/:interviewId", async (req, res) => {
    const { interviewId } = req.params;

    const interview = await prisma.interview.findUnique({ where: { id: interviewId } });
    if (!interview) {
        res.status(404).json({ message: "Interview not found" });
        return;
    }

    // Voice and model are chosen here, server-side, so the client cannot swap them.
    const sessionConfig = {
        type: "realtime",
        model: REALTIME_MODEL,
        audio: {
            input: {
                // Semantic VAD decides you have finished speaking based on whether
                // the sentence sounds complete, not merely on silence. With
                // eagerness "low" it waits noticeably longer through natural pauses,
                // which is what stops the interviewer talking over someone who is
                // still thinking mid-answer.
                turn_detection: {
                    type: "semantic_vad",
                    eagerness: "low",
                    create_response: true,
                    interrupt_response: true, // the candidate can still cut in
                },
            },
            output: { voice: "marin" },
        },
    };

    // Check configuration before doing any work, so a missing key produces a
    // precise, actionable message rather than a generic upstream failure.
    try {
        assertConfigured();
    } catch (error) {
        const message = (error as Error).message;
        console.error("session setup blocked:", message);
        res.status(503).json({
            message,
            hint:
                PROVIDER === "azure"
                    ? "Set AZURE_OPENAI_RESOURCE, AZURE_OPENAI_KEY and AZURE_OPENAI_DEPLOYMENT in apps/backend/.env, then restart the backend."
                    : "Set OPENAI_KEY in apps/backend/.env, or switch to Azure with REALTIME_PROVIDER=azure.",
            provider: PROVIDER,
        });
        return;
    }

    try {
        // On Azure this mints a short-lived ephemeral secret; on OpenAI it simply
        // returns the standing API key. Either way the credential never leaves
        // this server.
        const token = await getSdpAuthToken(sessionConfig);
        const { headers, body } = buildSdpRequest(req.body, sessionConfig, token);

        const sdpResponse = await fetch(callsUrl(), { method: "POST", headers, body });

        if (!sdpResponse.ok) {
            throw new Error(
                `${PROVIDER} returned ${sdpResponse.status}: ${await sdpResponse.text()}`,
            );
        }

        // The call id arrives in the Location header, e.g. /v1/realtime/calls/abc123.
        // We need it to attach the sideband control channel to this specific call.
        // Both providers behave identically here.
        const callId = sdpResponse.headers.get("Location")?.split("/").pop();
        if (!callId) {
            throw new Error(`${PROVIDER} did not return a call id`);
        }

        const answerSdp = await sdpResponse.text();

        // Configure the session BEFORE the browser gets its answer. Until the
        // browser applies this SDP no audio flows, so this is our one guaranteed
        // window to inject the prompt and replay history before the model speaks.
        await initSideband(callId, interviewId);

        res.type("application/sdp").send(answerSdp);
    } catch (error) {
        console.error("session setup failed:", error);
        // Pass the upstream reason through. This is a self-hosted tool with no
        // multi-tenancy, and an opaque "something went wrong" turns a two-minute
        // config fix into an hour of guesswork.
        res.status(502).json({
            message: "Could not start the interview session",
            reason: (error as Error).message,
            provider: PROVIDER,
        });
    }
});

/* ────────────────────────────────────────────────────────────────────────────
 * 3b. Is the interviewer still alive?
 *
 * The browser polls this. The WebRTC audio path can look perfectly healthy while
 * the control channel behind it has died, in which case the interviewer will
 * never speak again. Only the browser can rebuild the call, so it needs a way to
 * ask.
 * ──────────────────────────────────────────────────────────────────────────── */
app.get("/api/v1/session/:interviewId/health", (req, res) => {
    res.json({ live: isSidebandLive(req.params.interviewId) });
});

/* ────────────────────────────────────────────────────────────────────────────
 * 4. Store one candidate answer
 *
 * Called by the browser each time Deepgram finalises an utterance. This is the
 * only way the candidate's words reach our database — their audio goes to OpenAI
 * over a channel we never see.
 * ──────────────────────────────────────────────────────────────────────────── */
app.post("/api/v1/session/user/response/:interviewId", async (req, res) => {
    const { message } = req.body ?? {};

    if (typeof message !== "string" || !message.trim()) {
        res.status(400).json({ message: "Expected a non-empty message" });
        return;
    }

    try {
        await prisma.message.create({
            data: {
                interviewId: req.params.interviewId,
                type: "User",
                message: message.trim(),
            },
        });
        res.json({ message: "Message saved" });
    } catch (error) {
        console.error("could not save candidate answer:", error);
        res.status(404).json({ message: "Interview not found" });
    }
});

/* ────────────────────────────────────────────────────────────────────────────
 * 5. End the interview and score it
 *
 * Scoring happens exactly once, here, triggered by the candidate hanging up.
 * An earlier version scored lazily inside the GET /result handler, which meant
 * the frontend's 5-second poll could kick off several overlapping LLM calls for
 * the same interview.
 * ──────────────────────────────────────────────────────────────────────────── */
app.post("/api/v1/interview/:interviewId/end", async (req, res) => {
    const { interviewId } = req.params;

    // Close the control channel — the call is over.
    closeSideband(interviewId);

    const interview = await prisma.interview.findUnique({
        where: { id: interviewId },
        include: { conversations: { orderBy: { createdAt: "asc" } } },
    });

    if (!interview) {
        res.status(404).json({ message: "Interview not found" });
        return;
    }

    // Already scored (e.g. a double-click on "End interview"): nothing to redo.
    if (interview.status === "Done") {
        res.json({ status: "Done" });
        return;
    }

    // Answer immediately so the UI can navigate to the results page and start
    // polling; scoring continues in the background.
    res.json({ status: "Scoring" });

    try {
        const result = await calculateResult(interview.conversations);
        await prisma.interview.update({
            where: { id: interviewId },
            data: { status: "Done", score: result.score, feedback: result.feedback },
        });
    } catch (error) {
        console.error(`scoring failed for ${interviewId}:`, error);
        // Still mark it Done, with an honest message, so the results page cannot
        // spin forever waiting for a score that is never coming.
        await prisma.interview.update({
            where: { id: interviewId },
            data: {
                status: "Done",
                score: 0,
                feedback: "We could not generate feedback for this interview. Please try again.",
            },
        });
    }
});

/* ────────────────────────────────────────────────────────────────────────────
 * 6. Read the result
 *
 * Purely a read. The results page polls this until `status` is "Done".
 * ──────────────────────────────────────────────────────────────────────────── */
app.get("/api/v1/result/:interviewId", async (req, res) => {
    const interview = await prisma.interview.findUnique({
        where: { id: req.params.interviewId },
        include: {
            // Without an explicit order, Postgres makes no promise about row order
            // and the transcript can come back shuffled.
            conversations: { orderBy: { createdAt: "asc" } },
        },
    });

    if (!interview) {
        res.status(404).json({ message: "Interview not found" });
        return;
    }

    res.json({
        status: interview.status,
        score: interview.score,
        feedback: interview.feedback,
        transcript: interview.conversations.map((message) => ({
            type: message.type,
            content: message.message,
            createdAt: message.createdAt,
        })),
    });
});

app.listen(PORT, () => {
    console.log(`Backend running on http://localhost:${PORT}`);
    console.log(`Realtime provider: ${PROVIDER} (model/deployment: ${REALTIME_MODEL})`);

    // Surface a misconfigured provider at boot rather than on the first interview,
    // when the failure would look like an unexplained 502 to the candidate.
    try {
        assertConfigured();
    } catch (error) {
        console.warn(`  ⚠ ${(error as Error).message} — interviews will fail until this is set`);
    }
});
