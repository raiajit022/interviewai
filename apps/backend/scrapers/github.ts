/**
 * GitHub scraper.
 *
 * Accepts either form of input:
 *
 *   https://github.com/user-name              → every public repo, README of the top few
 *   https://github.com/user-name/repo-name    → that one repo, in depth
 *
 * The interviewer needs enough substance to ask real questions, so we fetch the
 * README as well as the metadata. A README is what actually explains what a
 * project *does* — repo names and one-line descriptions rarely do.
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
    language: string | null;
    topics: string[];
    /** README text, trimmed. Null when the repo has none or it could not be read. */
    readme: string | null;
};

export type ScrapeResult = {
    /** "profile" = many repos to choose from; "repo" = one specific project. */
    mode: "profile" | "repo";
    owner: string;
    repos: RepoSummary[];
};

/** A README beyond this is mostly badges, licence text and changelog noise. */
const README_CHAR_LIMIT = 6000;

/** How many repos get their README fetched, to bound both latency and rate limit. */
const README_FETCH_COUNT = 5;

let cachedAgent: HttpsProxyAgent<string> | null | undefined;

function getProxyAgent() {
    if (cachedAgent === undefined) {
        cachedAgent = process.env.PROXY_URL ? new HttpsProxyAgent(process.env.PROXY_URL) : null;
    }
    return cachedAgent ?? undefined;
}

function gh() {
    return {
        httpsAgent: getProxyAgent(),
        // GitHub rejects requests without a User-Agent.
        headers: { "User-Agent": "interviewai", Accept: "application/vnd.github+json" },
        timeout: 10_000,
    };
}

/**
 * Splits whatever the candidate pasted into an owner and, if present, a repo.
 *
 * Tolerates all of: a bare username, github.com/user, https://github.com/user/repo,
 * a trailing slash, a `.git` suffix, and deep links like /user/repo/tree/main.
 */
export function parseGithubInput(input: string): { owner: string; repo: string | null } {
    let s = input.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
    s = s.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/^github\.com\//i, "");

    const [owner, repo] = s.split("/").filter(Boolean);
    if (!owner) throw new Error("Could not read a GitHub username from that input");
    return { owner, repo: repo ?? null };
}

/** Fetches and trims a repo's README. Returns null rather than throwing. */
async function fetchReadme(owner: string, repo: string): Promise<string | null> {
    try {
        const { data } = await axios.get(
            `https://api.github.com/repos/${owner}/${repo}/readme`,
            {
                ...gh(),
                // This media type returns the decoded file rather than base64 JSON.
                headers: { ...gh().headers, Accept: "application/vnd.github.raw+json" },
            },
        );
        const text = typeof data === "string" ? data : "";
        if (!text.trim()) return null;

        // Strip badge images and HTML comments — pure noise that would eat the
        // model's context budget without telling it anything about the project.
        const cleaned = text
            .replace(/<!--[\s\S]*?-->/g, "")
            .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
            .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
            .replace(/\n{3,}/g, "\n\n")
            .trim();

        return cleaned.length > README_CHAR_LIMIT
            ? cleaned.slice(0, README_CHAR_LIMIT) + "\n\n[README truncated]"
            : cleaned;
    } catch {
        // No README, private, or rate limited — the interview still works without it.
        return null;
    }
}

function toSummary(repo: any, readme: string | null): RepoSummary {
    return {
        name: repo.name,
        fullName: repo.full_name,
        description: repo.description,
        starCount: repo.stargazers_count,
        language: repo.language ?? null,
        topics: repo.topics ?? [],
        readme,
    };
}

/**
 * @param input A username, a profile URL, or a full repository URL.
 */
export async function scrapeGithub(input: string): Promise<ScrapeResult> {
    const { owner, repo } = parseGithubInput(input);

    try {
        // ── A specific repository was given: go deep on just that one. ────────
        if (repo) {
            const { data } = await axios.get(
                `https://api.github.com/repos/${owner}/${repo}`,
                gh(),
            );
            const readme = await fetchReadme(owner, repo);
            return { mode: "repo", owner, repos: [toSummary(data, readme)] };
        }

        // ── A profile was given: list repos, then read the top few READMEs. ───
        const { data } = await axios.get(`https://api.github.com/users/${owner}/repos`, {
            ...gh(),
            // Most recently pushed first: the freshest work makes for the most
            // relevant interview questions.
            params: { sort: "pushed", per_page: 30 },
        });

        // Forks are rarely the candidate's own work, so they make poor material.
        const own = (data as any[]).filter((r) => !r.fork);
        const source = own.length ? own : (data as any[]);

        // Fetching every README would be 30 extra requests against a 60/hour limit.
        // The most-starred few are the ones worth discussing anyway.
        const ranked = [...source].sort((a, b) => b.stargazers_count - a.stargazers_count);
        const withReadme = new Set(
            ranked.slice(0, README_FETCH_COUNT).map((r) => r.name as string),
        );

        const repos = await Promise.all(
            source.map(async (r) =>
                toSummary(r, withReadme.has(r.name) ? await fetchReadme(owner, r.name) : null),
            ),
        );

        return { mode: "profile", owner, repos };
    } catch (error) {
        if (axios.isAxiosError(error) && error.response?.status === 404) {
            throw new Error(
                repo
                    ? `GitHub repository "${owner}/${repo}" does not exist or is private`
                    : `GitHub user "${owner}" does not exist`,
            );
        }
        if (axios.isAxiosError(error) && error.response?.status === 403) {
            throw new Error("GitHub rate limit reached — try again later or set PROXY_URL");
        }
        throw error;
    }
}
