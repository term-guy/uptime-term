import { log } from "../../src/util";
import { checkLogin } from "../util";
import type { AuthenticatedSocket } from "../types";
import {
    addPeer,
    fetchPeerState,
    getMeshKey,
    getNodeName,
    getOverview,
    isPageSharingEnabled,
    listPeers,
    saveMeshSettings,
} from "../mesh/mesh";
import { normalizePeerUrl } from "../mesh/protocol";

type Callback = (response: Record<string, unknown>) => void;

/**
 * Handlers for the servers page and its settings
 * @param socket Socket.io instance
 * @param onPeerAdded Starts the monitor of a new peer
 */
export function meshSocketHandler(
    socket: AuthenticatedSocket,
    onPeerAdded: (monitorID: number) => Promise<void>
): void {
    /**
     * Register an event for logged in users
     * @param event Event name
     * @param handler Returns the response, or throws
     */
    const on = (event: string, handler: (data: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
        socket.on(event, async (data: Record<string, unknown>, callback: Callback) => {
            try {
                checkLogin(socket);
                callback({ ok: true, ...(await handler(data ?? {})) });
            } catch (e) {
                log.debug("mesh", `${event}: ${(e as Error).message}`);
                callback({ ok: false, msg: (e as Error).message });
            }
        });
    };

    on("getMeshOverview", async () => ({ enabled: (await getMeshKey()) !== null, nodes: await getOverview() }));

    on("getMeshSettings", async () => ({
        name: await getNodeName(),
        key: (await getMeshKey()) ?? "",
        sharePages: await isPageSharingEnabled(),
        peers: await listPeers(),
    }));

    on("saveMeshSettings", async (data) => {
        await saveMeshSettings(data.name, data.key, data.sharePages !== false);
        return { msg: "Saved.", msgi18n: true };
    });

    on("testMeshPeer", async (data) => {
        const target = { url: normalizePeerUrl(data.url), ignoreTls: data.ignoreTls === true };
        const state = await fetchPeerState(target, 10000);
        return { msg: `${state.name} (${state.version})` };
    });

    on("addMeshPeer", async (data) => {
        const monitorID = await addPeer(data, socket.userID);
        await onPeerAdded(monitorID);
        return { msg: "successAdded", msgi18n: true, monitorID };
    });
}
