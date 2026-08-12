/**
 * GitHub profile scraper.
 *
 * Reads a candidate's public repositories so the interviewer has something real
 * to ask about. We deliberately keep only a small slice of each repo — name,
 * description, star count — because that is all the model needs, and a full
 * GitHub payload would waste a large amount of the prompt budget.
 *
 * ── About the proxy ─────────────────────────────────────────────────────────
 * Unauthenticated GitHub API requests are rate-limited to 60 per hour per IP.
 * Routing through a rotating proxy spreads requests across many IPs so a demo
 * doesn't die after a handful of interviews. It is optional: without PROXY_URL
 * the request goes out directly, which is fine for local development.
 */
import axios from "axios";
import { HttpsProxyAgent } from "https-proxy-agent";

/**
 * Deliberately a `type` and not an `interface`.
 *
 * Prisma's `InputJsonValue` requires an implicit index signature before a value
 * may be written to a Json column. Type aliases have one; interfaces do not, so
 * `interface RepoSummary` fails to typecheck at the `githubMetadata` assignment
 * with "Index signature for type 'string' is missing".
 */
export type RepoSummary = {
    name: string;
    fullName: string;
    description: string | null;
    starCount: number;
};

/**
 * Built once, on first use, rather than at import time.
 *
 * This used to be a module-level `new HttpsProxyAgent(process.env.PROXY_URL!)`,
 * which threw during import when the variable was unset and stopped the entire
 * server from starting — a confusing failure for anyone cloning the repo.
 */
let cachedAgent: HttpsProxyAgent<string> | null | undefined;

function getProxyAgent() {
    if (cachedAgent === undefined) {
        cachedAgent = process.env.PROXY_URL ? new HttpsProxyAgent(process.env.PROXY_URL) : null;
    }
    return cachedAgent ?? undefined;
}

export async function scrapeGithub(username: string): Promise<RepoSummary[]> {
    try {
        const response = await axios.get(`https://api.github.com/users/${username}/repos`, {
            httpsAgent: getProxyAgent(),
            // GitHub rejects requests without a User-Agent.
            headers: { "User-Agent": "interviewai", Accept: "application/vnd.github+json" },
            // Most recently pushed repos first: the freshest work makes for the
            // most relevant interview questions.
            params: { sort: "pushed", per_page: 30 },
            timeout: 10_000,
        });

        return response.data.map(
            (repo: any): RepoSummary => ({
                name: repo.name,
                fullName: repo.full_name,
                description: repo.description,
                starCount: repo.stargazers_count,
            }),
        );
    } catch (error) {
        if (axios.isAxiosError(error) && error.response?.status === 404) {
            throw new Error(`GitHub user "${username}" does not exist`);
        }
        throw error;
    }
}
