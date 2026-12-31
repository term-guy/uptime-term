import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import https from "node:https";
import axios from "axios";

/** Minimum length of the shared mesh key */
export const MIN_KEY_LENGTH = 32;

/** How far apart the clocks of two servers may be */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

export const HEADER_TIMESTAMP = "x-mesh-timestamp";
export const HEADER_NONCE = "x-mesh-nonce";
export const HEADER_SIGNATURE = "x-mesh-signature";

export type MeshEndpoint = "state" | "ping" | "observe";

/**
 * Validate a peer URL and bring it into one comparable form
 * @param input URL typed by the user
 * @returns URL without a trailing slash, query or hash
 * @throws If it is not a plain http(s) URL
 */
export function normalizePeerUrl(input: unknown): string {
    let url: URL;
    try {
        url = new URL(String(input ?? "").trim());
    } catch (_) {
        throw new Error("Invalid server URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("The server URL must start with http:// or https://");
    }
    if (url.username || url.password) {
        // The URL is shared with the other servers of the mesh
        throw new Error("The server URL must not contain a username or password");
    }
    return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * HMAC over newline separated parts
 * @param key Shared mesh key
 * @param parts Parts to sign
 * @returns Hex signature
 */
function sign(key: string, parts: string[]): string {
    return createHmac("sha256", key).update(parts.join("\n")).digest("hex");
}

/**
 * Constant time comparison of two signatures
 * @param expected Calculated signature
 * @param actual Received signature
 * @returns True if they match
 */
function signatureMatches(expected: string, actual: unknown): boolean {
    if (typeof actual !== "string") {
        return false;
    }
    const a = Buffer.from(expected);
    const b = Buffer.from(actual);
    return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Sign a request, the key itself is never sent
 * @param key Shared mesh key
 * @param endpoint Endpoint name
 * @param query Raw query string
 * @param now Current time
 * @returns Headers to send
 */
export function signRequest(key: string, endpoint: MeshEndpoint, query: string, now = Date.now()) {
    const timestamp = String(now);
    const nonce = randomBytes(16).toString("hex");
    return {
        [HEADER_TIMESTAMP]: timestamp,
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: sign(key, ["request", endpoint, query, timestamp, nonce]),
    };
}

/**
 * Verify the headers of an incoming request
 * @param key Shared mesh key
 * @param endpoint Endpoint name
 * @param query Raw query string
 * @param headers Request headers
 * @param now Current time
 * @returns Reason of the rejection, or null if the request is valid
 */
export function verifyRequest(
    key: string,
    endpoint: MeshEndpoint,
    query: string,
    headers: Record<string, unknown>,
    now = Date.now()
): string | null {
    const timestamp = String(headers[HEADER_TIMESTAMP] ?? "");
    const nonce = String(headers[HEADER_NONCE] ?? "");
    if (!signatureMatches(sign(key, ["request", endpoint, query, timestamp, nonce]), headers[HEADER_SIGNATURE])) {
        return "The mesh keys do not match";
    }
    if (!(Math.abs(now - Number(timestamp)) <= MAX_CLOCK_SKEW_MS)) {
        return "The clocks of the two servers differ by more than 5 minutes";
    }
    return null;
}

/**
 * Sign a response, bound to the nonce of its request
 * @param key Shared mesh key
 * @param nonce Nonce of the request
 * @param body Raw response body
 * @returns Hex signature
 */
export function signResponse(key: string, nonce: string, body: string): string {
    return sign(key, ["response", nonce, body]);
}

export interface MeshTarget {
    url: string;
    ignoreTls: boolean;
}

/**
 * Call an endpoint of a peer and verify that the answer comes from a mesh member
 * @param key Shared mesh key
 * @param target Peer to call
 * @param endpoint Endpoint name
 * @param params Query parameters
 * @param timeoutMs Time limit of the whole call
 * @returns Parsed response body
 * @throws If the peer is unreachable or not trusted
 */
export async function callPeer(
    key: string,
    target: MeshTarget,
    endpoint: MeshEndpoint,
    params: Record<string, string>,
    timeoutMs: number
): Promise<unknown> {
    const query = new URLSearchParams(params).toString();
    const headers = signRequest(key, endpoint, query);
    const base = normalizePeerUrl(target.url);

    const response = await axios.get(`${base}/api/mesh/${endpoint}${query ? "?" + query : ""}`, {
        headers,
        // `timeout` does not cover connecting, the signal does
        timeout: timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
        maxContentLength: MAX_RESPONSE_BYTES,
        maxRedirects: 3,
        responseType: "text",
        transformResponse: (data) => data,
        validateStatus: () => true,
        httpsAgent: new https.Agent({ rejectUnauthorized: !target.ignoreTls }),
    });

    const body = String(response.data ?? "");

    if (response.status !== 200) {
        let reason = "";
        try {
            reason = String(JSON.parse(body).msg ?? "").slice(0, 200);
        } catch (_) {}
        throw new Error(`${response.status} - ${reason || response.statusText || "Request failed"}`);
    }

    if (!signatureMatches(signResponse(key, headers[HEADER_NONCE], body), response.headers[HEADER_SIGNATURE])) {
        throw new Error("The response is not signed with the mesh key, is this URL an Uptime Kuma mesh server?");
    }

    return JSON.parse(body);
}
