/**
 * Post-interview scoring.
 *
 * Once the call ends we hand the whole transcript to a text LLM (Gemini) and ask
 * for a score out of 10 plus written feedback. This is a separate model from the
 * one that conducted the interview: the realtime voice model is optimised for
 * low-latency conversation, while judging an interview is a slower, more
 * analytical task where a normal text model does better and costs less.
 */
import { z } from "zod";
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });

// Overridable so the project keeps working as model names change.
const MODEL = process.env.GEMINI_MODEL ?? "gemini-3.6-flash";

/**
 * What we expect back. Zod validates the model's reply at runtime — an LLM can
 * always return something unexpected, and this is the boundary where we catch it.
 */
const ResultSchema = z.object({
    feedback: z.string(),
    score: z.number().int().min(0).max(10),
});

export type InterviewResult = z.infer<typeof ResultSchema>;

/**
 * The same shape described to Gemini, in the JSON Schema subset it accepts.
 * Passing this as `responseSchema` constrains decoding, so the model can only
 * emit JSON matching this structure.
 */
const RESPONSE_SCHEMA = {
    type: "object",
    properties: {
        feedback: { type: "string", description: "Constructive feedback for the candidate" },
        score: { type: "integer", description: "Score out of 10 for the interview" },
    },
    required: ["feedback", "score"],
};

const RESULT_PROMPT = `You are an expert technical interviewer evaluating a completed interview.

Score the candidate out of 10 and write a short paragraph of constructive feedback
addressed directly to them. Judge the substance of their answers — technical depth,
clarity, and whether they actually answered what was asked. Do not penalise them for
transcription errors or filler words; the transcript comes from automatic speech
recognition and is imperfect.

The interview may be conducted in English, Hindi, or Hinglish (the two mixed in one
sentence). Judge only the technical substance — never the language chosen, their
fluency, or their grammar. A correct answer given in Hindi is worth exactly as much
as the same answer in English. Write your feedback in English regardless.

If the candidate barely spoke or the transcript is essentially empty, say so plainly
and score accordingly.

Transcript (chronological):
{{USER_TRANSCRIPT}}`;

type TranscriptMessage = {
    type: "Assistant" | "User";
    message: string;
    createdAt: Date;
};

export async function calculateResult(messages: TranscriptMessage[]): Promise<InterviewResult> {
    // Send the model a clean "Interviewer: ... / Candidate: ..." script rather
    // than raw database rows full of ids and timestamps it does not need.
    const transcript = messages
        .map((m) => `${m.type === "Assistant" ? "Interviewer" : "Candidate"}: ${m.message}`)
        .join("\n");

    const response = await ai.models.generateContent({
        model: MODEL,
        contents: RESULT_PROMPT.replace("{{USER_TRANSCRIPT}}", transcript || "(no conversation recorded)"),
        config: {
            // Structured output: ask for JSON and constrain it to our schema.
            responseMimeType: "application/json",
            responseSchema: RESPONSE_SCHEMA,
        },
    });

    const text = response.text ?? "";

    // Belt and braces: even in JSON mode a model occasionally wraps its answer in
    // a ```json fence, which would break JSON.parse.
    const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");

    return ResultSchema.parse(JSON.parse(cleaned));
}
