import express from "express";
import { log } from "../../src/util";
import { getMeshKey, getNodeId, getState, observe } from "../mesh/mesh";
import { HEADER_NONCE, HEADER_SIGNATURE, signResponse, verifyRequest, type MeshEndpoint } from "../mesh/protocol";

const router = express.Router();

/**
 * Register an endpoint that only answers servers with the same mesh key
 * @param endpoint Endpoint name
 * @param resolve Creates the response body
 */
function register(endpoint: MeshEndpoint, resolve: (query: URLSearchParams) => Promise<unknown>): void {
    router.get(`/api/mesh/${endpoint}`, async (request, response) => {
        try {
            const key = await getMeshKey();
            if (!key) {
                response.status(404).json({ ok: false, msg: "The mesh is not set up on this server" });
                return;
            }

            const query = request.originalUrl.split("?")[1] ?? "";
            const rejection = verifyRequest(key, endpoint, query, request.headers);
            if (rejection) {
                log.warn("mesh", `Rejected a ${endpoint} request: ${rejection}`);
                response.status(401).json({ ok: false, msg: rejection });
                return;
            }

            const body = JSON.stringify(await resolve(new URLSearchParams(query)));
            response.setHeader("Content-Type", "application/json");
            response.setHeader("Cache-Control", "no-store");
            response.setHeader(HEADER_SIGNATURE, signResponse(key, String(request.headers[HEADER_NONCE]), body));
            response.send(body);
        } catch (e) {
            log.error("mesh", `Failed to answer ${endpoint}: ${(e as Error).message}`);
            response.status(500).json({ ok: false, msg: "Internal server error" });
        }
    });
}

register("ping", async () => ({ nodeId: await getNodeId() }));
register("state", () => getState());
register("observe", (query) => observe(query.get("node") ?? "", query.get("url") ?? ""));

export default router;
