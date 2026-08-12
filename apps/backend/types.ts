/**
 * Request body schemas.
 *
 * TypeScript types vanish at compile time, so they cannot protect a running
 * server from a malformed request. Zod schemas are ordinary runtime values that
 * validate incoming JSON and narrow its type at the same time — one definition
 * doing both jobs.
 */
import z from "zod";

/** Body for POST /api/v1/pre-interview */
export const PreInterviewBody = z.object({
    github: z.string().min(1, "A GitHub profile URL is required"),
});

export type PreInterviewBody = z.infer<typeof PreInterviewBody>;
