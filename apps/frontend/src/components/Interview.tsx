/**
 * The live interview screen.
 *
 * This is the most involved component in the app because it juggles three
 * independent real-time connections at once:
 *
 *   1. WebRTC to OpenAI     — two-way voice with the interviewer. Audio goes
 *                             browser <-> OpenAI directly; our server only helps
 *                             with the initial handshake.
 *   2. WebSocket to Deepgram — a one-way copy of the microphone, transcribed to
 *                             text so the candidate's answers can be stored.
 *   3. Web Audio analysers   — read the volume of both sides so the orbs on
 *                             screen react to whoever is speaking.
 *
 * The same microphone stream feeds both (1) and (2); a MediaStream can have many
 * consumers, so we capture it once and share it.
 */
import { BACKEND_URL } from "@/lib/config";
import axios from "axios";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { AlertCircle, Bot, Loader2, PhoneOff, User } from "lucide-react";
import { DeepgramClient } from "@deepgram/sdk";
import { Button } from "./ui/button";
import { VoiceOrb } from "./VoiceOrb";

type Status = "connecting" | "live" | "reconnecting" | "ending" | "failed";

/**
 * Attaches an analyser to an audio stream and returns a function that reports
 * its current loudness, from 0 (silence) to 1 (loud).
 *
 * The analyser gives us raw waveform samples. We convert them to a single number
 * using RMS (root mean square): square every sample so positive and negative
 * swings both count, average them, then take the square root. That is a standard
 * measure of signal energy, and it tracks perceived loudness far better than
 * simply taking the largest sample.
 */
function createLevelMeter(ctx: AudioContext, stream: MediaStream) {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512; // how many samples we look at per reading
    analyser.smoothingTimeConstant = 0.8; // damping, so the orbs don't flicker
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);

    return () => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
            // Samples arrive as bytes centred on 128; shift to -1..1.
            const v = (data[i]! - 128) / 128;
            sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        // Speech sits low in this range, so boost it and clamp at 1.
        return Math.min(1, rms * 3.2);
    };
}

export function Interview() {
    const { interviewId } = useParams();
    const navigate = useNavigate();

    const [status, setStatus] = useState<Status>("connecting");
    const [aiLevel, setAiLevel] = useState(0);
    const [userLevel, setUserLevel] = useState(0);

    // Everything that must be torn down when the user leaves this page. These are
    // refs rather than state because changing them should never trigger a re-render.
    const pcRef = useRef<RTCPeerConnection | null>(null);
    // Deepgram's live-connection wrapper; `any` because the SDK does not export
    // the wrapper's type in a form we can name here.
    const dgConnectionRef = useRef<any>(null);
    const recorderRef = useRef<MediaRecorder | null>(null);
    const userStreamRef = useRef<MediaStream | null>(null);
    const audioCtxRef = useRef<AudioContext | null>(null);
    const rafRef = useRef<number | null>(null);

    // Set only when the candidate clicks "End interview". Everything else — a
    // dropped network, a call torn down upstream — is treated as recoverable and
    // triggers a reconnect rather than ending the session.
    const endedByUserRef = useRef(false);
    // Guards against two reconnect attempts running at once.
    const reconnectingRef = useRef(false);
    const reconnectAttemptsRef = useRef(0);
    // Held in refs so a reconnect can swap the AI meter without the render loop
    // losing track of it.
    const aiMeterRef = useRef<(() => number) | null>(null);
    const userMeterRef = useRef<(() => number) | null>(null);
    const healthTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    /**
     * Performs the SDP handshake on a peer connection, wiring up the mic track and
     * the remote-audio handler.
     *
     * Split out from setup so a dropped call can be rebuilt without touching the
     * microphone, the Deepgram socket, or the page — the candidate keeps talking
     * and a fresh call is negotiated underneath them.
     */
    async function connectCall(
        pc: RTCPeerConnection,
        micStream: MediaStream,
        audioCtx: AudioContext,
        setAiMeter: (m: () => number) => void,
    ) {
        const audioEl = document.createElement("audio");
        audioEl.autoplay = true;
        pc.ontrack = (e) => {
            const stream = e.streams[0]!;
            audioEl.srcObject = stream;
            setAiMeter(createLevelMeter(audioCtx, stream));
        };

        pc.addTrack(micStream.getTracks()[0]!);

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        const sdpResponse = await fetch(`${BACKEND_URL}/api/v1/session/${interviewId}`, {
            method: "POST",
            body: offer.sdp,
            headers: { "Content-Type": "application/sdp" },
        });

        if (!sdpResponse.ok) {
            // The backend reports precisely what went wrong — a 503 means it is
            // misconfigured (missing keys), a 502 means the upstream provider
            // rejected us. Show that verbatim rather than guessing.
            const detail = await sdpResponse.json().catch(() => null);
            const parts = [
                detail?.message ?? `Request failed (HTTP ${sdpResponse.status})`,
                detail?.reason,
                detail?.hint,
            ].filter(Boolean);
            throw new Error(parts.join("\n\n"));
        }

        // Applying the answer completes the negotiation and audio starts flowing.
        await pc.setRemoteDescription({ type: "answer", sdp: await sdpResponse.text() });

        // Watch for the call dropping. Azure tears a call down for reasons outside
        // our control, and without this the page would sit on "Interview live"
        // while nothing actually works.
        pc.onconnectionstatechange = () => {
            const s = pc.connectionState;
            if (s === "failed" || s === "disconnected" || s === "closed") {
                console.warn(`WebRTC connection ${s} — attempting to reconnect`);
                reconnectCall();
            }
        };
    }

    /**
     * Rebuilds the call after it drops, without ending the interview.
     *
     * The server replays the stored transcript into the new session, so the
     * interviewer resumes mid-conversation rather than starting over. Retries with
     * backoff and keeps trying — the interview only ends when the candidate says so.
     */
    async function reconnectCall() {
        if (endedByUserRef.current || reconnectingRef.current) return;
        reconnectingRef.current = true;
        setStatus("reconnecting");

        const micStream = userStreamRef.current;
        const audioCtx = audioCtxRef.current;
        if (!micStream || !audioCtx) {
            reconnectingRef.current = false;
            return;
        }

        while (!endedByUserRef.current) {
            reconnectAttemptsRef.current += 1;
            const attempt = reconnectAttemptsRef.current;

            try {
                // Drop the dead peer connection before building a new one.
                pcRef.current?.close();
                const pc = new RTCPeerConnection();
                pcRef.current = pc;

                await connectCall(pc, micStream, audioCtx, (m) => (aiMeterRef.current = m));

                console.log(`Reconnected on attempt ${attempt}`);
                reconnectAttemptsRef.current = 0;
                reconnectingRef.current = false;
                setStatus("live");
                return;
            } catch (error) {
                console.error(`Reconnect attempt ${attempt} failed:`, error);
                // Back off, but cap it — the candidate is waiting, and giving up
                // entirely would end an interview they never chose to end.
                const delay = Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15000);
                await new Promise((r) => setTimeout(r, delay));
            }
        }

        reconnectingRef.current = false;
    }

    useEffect(() => {
        // React may unmount this component while the async setup below is still
        // running. This flag lets each step bail out instead of connecting things
        // that nobody will ever tear down.
        let cancelled = false;

        (async () => {
            const pc = new RTCPeerConnection();
            pcRef.current = pc;

            const audioCtx = new AudioContext();
            audioCtxRef.current = audioCtx;
            // The interviewer's audio element and meter are wired up inside
            // connectCall, so that a reconnect re-establishes them too.

            // ── Capture the microphone ────────────────────────────────────────
            // Prompts the browser's permission dialog on first use.
            const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (cancelled) {
                micStream.getTracks().forEach((t) => t.stop());
                return;
            }
            userStreamRef.current = micStream;
            userMeterRef.current = createLevelMeter(audioCtx, micStream);

            // ── Transcribe the candidate with Deepgram ────────────────────────
            // The token is minted by our backend and lives for a few minutes, so
            // the permanent Deepgram key never reaches the browser.
            try {
                const { data } = await axios.get(`${BACKEND_URL}/api/v1/deepgram-token`);
                if (cancelled) return;

                const deepgram = new DeepgramClient({ accessToken: data.token });

                const connection = await deepgram.listen.v1.connect({
                    // Access tokens use the Bearer scheme (a permanent API key would
                    // use "Token <key>" — but that never reaches the browser).
                    Authorization: `Bearer ${data.token}`,
                    model: "nova-3",
                    // "multi" enables code-switching rather than pinning one language.
                    // With language: "en" a Hindi or Hinglish answer transcribes as
                    // garbage, so the stored transcript — and therefore the scoring —
                    // would be nonsense even though the spoken interview went fine.
                    language: "multi",
                    // These are serialised into the connection query string, so the
                    // SDK types them as strings rather than booleans.
                    smart_format: "true", // punctuation and capitalisation
                    punctuate: "true",
                    // We only want completed sentences. Interim results are Deepgram's
                    // running guesses, which change as you speak — storing those would
                    // fill the transcript with half-finished fragments.
                    interim_results: "false",
                    // Treat ~300ms of silence as the end of an utterance.
                    endpointing: 300,
                });
                dgConnectionRef.current = connection;

                connection.on("message", (event: any) => {
                    if (event?.type !== "Results") return;
                    const transcript = event.channel?.alternatives?.[0]?.transcript;
                    if (!transcript || event.is_final === false) return;

                    axios
                        .post(`${BACKEND_URL}/api/v1/session/user/response/${interviewId}`, {
                            message: transcript,
                        })
                        .catch(() => {
                            // A dropped transcript line should never interrupt the
                            // interview; the conversation itself is unaffected.
                        });
                });

                connection.on("error", (err: unknown) => {
                    console.error("Deepgram connection error:", err);
                });

                // The v5 SDK builds the socket in a closed state, so listeners can be
                // attached first. It must be opened explicitly — without this call,
                // waitForOpen() never resolves.
                connection.connect();

                // waitForOpen() has no internal timeout. Transcription is optional,
                // so it must never be able to block the interview from starting —
                // without this race, a Deepgram outage leaves the user on the
                // "Setting up…" spinner forever with no error ever surfacing.
                await Promise.race([
                    connection.waitForOpen(),
                    new Promise((_, reject) =>
                        setTimeout(() => reject(new Error("Deepgram did not connect in 8s")), 8000),
                    ),
                ]);

                // Ship microphone audio to Deepgram in 250ms chunks.
                const mediaRecorder = new MediaRecorder(micStream, { mimeType: "audio/webm" });
                recorderRef.current = mediaRecorder;
                mediaRecorder.addEventListener("dataavailable", (event) => {
                    // readyState 1 === OPEN. Sending to a closing socket throws.
                    if (event.data.size > 0 && connection.socket?.readyState === 1) {
                        connection.socket.send(event.data);
                    }
                });
                mediaRecorder.start(250);
            } catch (error) {
                // Transcription is a nice-to-have: without it we lose the written
                // record, but the spoken interview still works, so we carry on.
                console.error("Deepgram transcription unavailable:", error);
            }

            if (cancelled) return;

            // ── WebRTC handshake ──────────────────────────────────────────────
            // Send our microphone track, describe the connection we want in an
            // SDP "offer", and let the backend trade it with OpenAI for an "answer".
            await connectCall(pc, micStream, audioCtx, (m) => (aiMeterRef.current = m));

            if (cancelled) return;
            setStatus("live");

            // ── Drive both volume meters from one animation loop ──────────────
            // requestAnimationFrame runs about 60 times a second and pauses when
            // the tab is hidden, which is exactly what we want for visuals.
            const tick = () => {
                if (aiMeterRef.current) setAiLevel(aiMeterRef.current());
                if (userMeterRef.current) setUserLevel(userMeterRef.current());
                rafRef.current = requestAnimationFrame(tick);
            };
            rafRef.current = requestAnimationFrame(tick);

            // ── Watch the control channel, not just the audio path ────────────
            // WebRTC can stay "connected" while the sideband behind it has died,
            // in which case the interviewer never speaks again and nothing in the
            // browser notices. Poll the backend and rebuild the call if it reports
            // the interviewer is gone.
            healthTimerRef.current = setInterval(async () => {
                if (endedByUserRef.current || reconnectingRef.current) return;
                try {
                    const { data } = await axios.get(
                        `${BACKEND_URL}/api/v1/session/${interviewId}/health`,
                    );
                    if (!data.live) {
                        console.warn("Interviewer channel is down — reconnecting");
                        reconnectCall();
                    }
                } catch {
                    // A failed health check alone is not proof the call is dead.
                }
            }, 5000);
        })().catch((error) => {
            // The screen stays deliberately terse, so the console is the only place
            // the actual cause appears — keep it detailed.
            console.error("Interview setup failed:", error?.message ?? error);
            if (cancelled) return;
            // Surface the failure instead of leaving the user on a spinner forever.
            setStatus("failed");
            cleanup();
        });

        // Runs when the component unmounts — including on a refresh or a back
        // navigation. Without this the microphone would stay live.
        return () => {
            cancelled = true;
            // Leaving the page is an intentional end, not a dropped call — without
            // this, closing the peer connection would trigger a reconnect loop on a
            // component that no longer exists.
            endedByUserRef.current = true;
            cleanup();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [interviewId]);

    /** Releases the microphone and closes every connection this page opened. */
    function cleanup() {
        if (healthTimerRef.current) clearInterval(healthTimerRef.current);
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        if (recorderRef.current?.state !== "inactive") recorderRef.current?.stop();
        if (dgConnectionRef.current?.socket?.readyState === 1) {
            dgConnectionRef.current.socket.close();
        }
        userStreamRef.current?.getTracks().forEach((t) => t.stop());
        pcRef.current?.getSenders().forEach((s) => s.track?.stop());
        pcRef.current?.close();
        audioCtxRef.current?.close().catch(() => {});
    }

    /**
     * Ends the interview: tears everything down, tells the backend to score it,
     * then moves to the results page.
     */
    async function endInterview() {
        // Must be set before cleanup(), or closing the peer connection would look
        // like a dropped call and kick off a reconnect.
        endedByUserRef.current = true;
        setStatus("ending");
        cleanup();

        try {
            await axios.post(`${BACKEND_URL}/api/v1/interview/${interviewId}/end`);
        } catch (error) {
            // Even if this fails the results page will poll and report the state.
            console.error("Could not end the interview cleanly:", error);
        }

        navigate(`/result/${interviewId}`);
    }

    // Decide who is talking so only one orb lights up: the louder side wins.
    const aiSpeaking = aiLevel > 0.06 && aiLevel >= userLevel;
    const userSpeaking = userLevel > 0.06 && userLevel > aiLevel;

    return (
        <main className="flex h-screen w-screen flex-col overflow-hidden">
            {/* Header: connection state */}
            <header className="flex items-center justify-between px-6 py-5">
                <div className="flex items-center gap-2 text-sm font-medium">
                    <span className="relative flex size-2.5">
                        <span
                            className={
                                status === "live"
                                    ? "absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"
                                    : "hidden"
                            }
                        />
                        <span
                            className={
                                "relative inline-flex size-2.5 rounded-full " +
                                (status === "live"
                                    ? "bg-emerald-400"
                                    : status === "failed"
                                      ? "bg-red-500"
                                      : status === "reconnecting"
                                        ? "bg-orange-400"
                                        : "bg-amber-400")
                            }
                        />
                    </span>
                    {status === "connecting"
                        ? "Connecting…"
                        : status === "reconnecting"
                          ? "Reconnecting — keep talking, we'll pick up where you left off"
                          : status === "ending"
                            ? "Wrapping up…"
                            : status === "failed"
                              ? "Connection failed"
                              : "Interview live"}
                </div>
                <span className="text-sm text-muted-foreground">AI Interview</span>
            </header>

            {/* Stage: the two speaking orbs */}
            <div className="flex flex-1 items-center justify-center px-6">
                {status === "failed" ? (
                    <div className="flex max-w-lg flex-col items-center gap-4 text-center">
                        <div className="grid size-12 place-items-center rounded-full bg-red-500/10">
                            <AlertCircle className="size-6 text-red-400" />
                        </div>
                        {/* Deliberately terse for the candidate. The diagnostic detail
                            still reaches the developer console via the catch below. */}
                        <p className="font-medium">Could not start the interview</p>
                        <div className="mt-2 flex gap-3">
                            <Button variant="outline" onClick={() => window.location.reload()}>
                                Try again
                            </Button>
                            <Button variant="ghost" onClick={() => navigate("/")}>
                                Start over
                            </Button>
                        </div>
                    </div>
                ) : status === "connecting" ? (
                    <div className="flex flex-col items-center gap-3 text-muted-foreground">
                        <Loader2 className="size-7 animate-spin" />
                        <p className="text-sm">Setting up your interview & microphone…</p>
                    </div>
                ) : (
                    <div className="flex w-full max-w-3xl items-center justify-center gap-12 sm:gap-24">
                        <VoiceOrb
                            level={aiLevel}
                            speaking={aiSpeaking}
                            label="Interviewer"
                            sublabel="Listening"
                            icon={Bot}
                            accent="violet"
                        />
                        <VoiceOrb
                            level={userLevel}
                            speaking={userSpeaking}
                            label="You"
                            sublabel="Mic on"
                            icon={User}
                            accent="emerald"
                        />
                    </div>
                )}
            </div>

            {/* Controls — nothing to end if setup never succeeded */}
            <footer className="flex justify-center px-6 py-8">
                {status !== "failed" && (
                <Button
                    variant="destructive"
                    size="lg"
                    onClick={endInterview}
                    disabled={status === "ending"}
                    className="gap-2 rounded-full px-6"
                >
                    {status === "ending" ? (
                        <Loader2 className="size-4 animate-spin" />
                    ) : (
                        <PhoneOff className="size-4" />
                    )}
                    End interview
                </Button>
                )}
            </footer>
        </main>
    );
}
