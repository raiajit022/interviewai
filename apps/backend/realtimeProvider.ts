/**
 * Which Realtime backend we talk to: OpenAI directly, or Azure AI Foundry.
 *
 * Both expose the *same* Realtime API shape — an SDP exchange that returns a
 * `Location` header carrying a call id, and a WebSocket that attaches to that
 * call by id. Only three things differ:
 *
 *   1. the host              (api.openai.com vs <resource>.openai.azure.com)
 *   2. the path prefix       (/v1/... vs /openai/v1/...)
 *   3. how the SDP POST is authenticated
 *
 * Azure's SDP endpoint will not accept a long-lived API key. It requires an
 * *ephemeral* client secret, minted server-side from `/realtime/client_secrets`
 * and valid for about a minute. That is one extra request per interview, which
 * is why `getSdpAuthToken()` exists at all. The sideband WebSocket, by contrast,
 * authenticates with the ordinary key on both providers.
 *
 * Set REALTIME_PROVIDER=azure to use Azure; anything else (or unset) uses OpenAI.
 */

export type RealtimeProvider = "openai" | "azure";

export const PROVIDER: RealtimeProvider =
    process.env.REALTIME_PROVIDER?.toLowerCase() === "azure" ? "azure" : "openai";

/** Azure resource name, i.e. the `<name>` in `<name>.openai.azure.com`. */
const AZURE_RESOURCE = process.env.AZURE_OPENAI_RESOURCE ?? "";
const AZURE_API_KEY = process.env.AZURE_OPENAI_KEY ?? "";

/**
 * The model to run. On OpenAI this is a model name; on Azure it is the name of
 * *your deployment*, which you choose when deploying the model in AI Foundry and
 * which is often different from the underlying model name.
 */
export const REALTIME_MODEL =
    PROVIDER === "azure"
        ? (process.env.AZURE_OPENAI_DEPLOYMENT ?? "gpt-realtime")
        : (process.env.OPENAI_REALTIME_MODEL ?? "gpt-realtime");

const azureBase = () => `https://${AZURE_RESOURCE}.openai.azure.com/openai/v1`;

/** Where the browser's SDP offer gets POSTed. */
export function callsUrl(): string {
    return PROVIDER === "azure"
        ? `${azureBase()}/realtime/calls`
        : "https://api.openai.com/v1/realtime/calls";
}

/** The sideband control socket for an in-progress call. */
export function sidebandUrl(callId: string): string {
    return PROVIDER === "azure"
        ? `wss://${AZURE_RESOURCE}.openai.azure.com/openai/v1/realtime?call_id=${callId}`
        : `wss://api.openai.com/v1/realtime?call_id=${callId}`;
}

/**
 * Headers that authenticate the sideband WebSocket.
 *
 * The two providers differ here, and it is not interchangeable. OpenAI wants the
 * standing key as `Authorization: Bearer`. Azure rejects that same key under
 * Bearer — it accepts either its own `api-key` header, or a Bearer *ephemeral*
 * token. We use `api-key`, because the ephemeral token minted for the SDP
 * exchange is short-lived and the sideband must outlive it for the whole call.
 *
 * Getting this wrong fails as `Expected 101 status code`, which looks like a
 * networking or URL problem rather than an auth one.
 */
export function sidebandHeaders(): Record<string, string> {
    return PROVIDER === "azure"
        ? { "api-key": AZURE_API_KEY }
        : { Authorization: `Bearer ${process.env.OPENAI_KEY ?? ""}` };
}

/**
 * Fails fast, at startup rather than mid-interview, if the selected provider is
 * missing the configuration it needs.
 */
export function assertConfigured(): void {
    if (PROVIDER === "azure") {
        if (!AZURE_RESOURCE) throw new Error("AZURE_OPENAI_RESOURCE is not set");
        if (!AZURE_API_KEY) throw new Error("AZURE_OPENAI_KEY is not set");
    } else if (!process.env.OPENAI_KEY) {
        throw new Error("OPENAI_KEY is not set");
    }
}

/**
 * Returns the token to authenticate the SDP exchange with.
 *
 * OpenAI accepts the standing API key. Azure does not: it needs an ephemeral
 * client secret, and minting one is also where Azure wants the session config
 * (model and voice), so that is passed in here rather than alongside the SDP.
 */
export async function getSdpAuthToken(sessionConfig: {
    type: string;
    model: string;
    audio: { output: { voice: string } };
}): Promise<string> {
    if (PROVIDER !== "azure") {
        return process.env.OPENAI_KEY ?? "";
    }

    const response = await fetch(`${azureBase()}/realtime/client_secrets`, {
        method: "POST",
        headers: {
            "api-key": AZURE_API_KEY,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ session: sessionConfig }),
    });

    if (!response.ok) {
        throw new Error(
            `Azure client_secrets returned ${response.status}: ${await response.text()}`,
        );
    }

    const data = (await response.json()) as { value?: string };
    if (!data.value) {
        throw new Error("Azure did not return an ephemeral token");
    }
    return data.value;
}

/**
 * Builds the SDP request body.
 *
 * OpenAI takes multipart form data carrying both the SDP and the session config.
 * Azure takes the raw SDP as the body, because its session config was already
 * supplied when the ephemeral token was minted.
 */
export function buildSdpRequest(
    offerSdp: string,
    sessionConfig: object,
    token: string,
): { headers: Record<string, string>; body: BodyInit } {
    if (PROVIDER === "azure") {
        return {
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/sdp",
            },
            body: offerSdp,
        };
    }

    const formData = new FormData();
    formData.set("sdp", offerSdp);
    formData.set("session", JSON.stringify(sessionConfig));
    return {
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
    };
}
