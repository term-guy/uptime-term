import { randomUUID } from "node:crypto";
import os from "node:os";
import dayjs from "dayjs";
import { R } from "redbean-node";
import { z } from "zod";
import { DOWN, MAINTENANCE, UP, log } from "../../src/util";
import { Settings } from "../settings";
import { MonitorStats } from "../monitor-stats";
import checkVersion from "../check-version";
import { callPeer, MIN_KEY_LENGTH, normalizePeerUrl, type MeshTarget } from "./protocol";
import { decideDownAction, tally, type Vote } from "./quorum";
import {
    getSharedPages,
    isPageSharingEnabled,
    parsePageLink,
    removePeerPages,
    syncPeerPages,
    type MeshPage,
} from "./pages";

/** Monitor type of a check that watches another server of the mesh */
export const MESH_PEER_TYPE = "mesh-peer";

/** Time limit of the check another server runs on our behalf */
const PROBE_TIMEOUT_MS = 5000;
/** Has to be longer than PROBE_TIMEOUT_MS, the other server probes before it answers */
const OBSERVE_TIMEOUT_MS = 9000;
const STATE_CACHE_MS = 5000;
/** The snapshot is kept in memory, the copy in the database only matters after a restart */
const SNAPSHOT_SAVE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_MSG_LENGTH = 300;

const beatFields = {
    status: z.number().nullable(),
    ping: z.number().nullable(),
    msg: z.string(),
    time: z.string().nullable(),
};

const peerLinkSchema = z.object({
    nodeId: z.string().nullable(),
    url: z.string(),
    name: z.string(),
    active: z.boolean(),
    ...beatFields,
});

const sharedMonitorSchema = z.object({
    id: z.number(),
    name: z.string(),
    type: z.string(),
    active: z.boolean(),
    uptime24: z.number().nullable(),
    ...beatFields,
});

/** Result of checking a page that belongs to another server */
const pageCheckSchema = z.object({
    ownerId: z.string(),
    monitorId: z.number(),
    active: z.boolean(),
    ...beatFields,
});

const stateSchema = z.object({
    nodeId: z.string().min(1).max(64),
    name: z.string(),
    version: z.string(),
    peers: z.array(peerLinkSchema),
    monitors: z.array(sharedMonitorSchema),
    // Missing in the first version of the mesh. Each page is validated when it is copied.
    pages: z.array(z.unknown()).default([]),
    pageChecks: z.array(pageCheckSchema).default([]),
});

const pingSchema = z.object({ nodeId: z.string() });

const observationSchema = z.object({
    observes: z.boolean(),
    nodeId: z.string(),
    name: z.string(),
    down: z.boolean().optional(),
    canNotify: z.boolean().optional(),
    alerted: z.boolean().optional(),
});

export type MeshState = z.infer<typeof stateSchema>;
type PeerLink = z.infer<typeof peerLinkSchema>;
type PageCheckResult = z.infer<typeof pageCheckSchema>;
type Observation = z.infer<typeof observationSchema>;

/** Everything known about one peer, by monitor id */
interface PeerRecord {
    nodeId: string | null;
    snapshot: MeshState | null;
    receivedAt: number | null;
    alerted: boolean;
    /** The other servers agreed that it is down */
    incident: boolean;
    waitedChecks: number;
    savedAt: number;
}

/** Row of the `monitor` table joined with its latest heartbeat */
interface MonitorRow {
    id: number;
    name: string;
    type: string;
    url: string | null;
    active: number;
    interval: number;
    ignore_tls: number;
    status: number | null;
    ping: number | null;
    msg: string | null;
    time: string | null;
    config: string | null;
}

/** The parts of a monitor bean used here */
interface PeerMonitor {
    id: number;
    name: string;
    url: string;
    timeout: number;
    getIgnoreTls(): boolean;
}

interface Beat {
    status: number;
    msg: string;
    ping?: number | null;
}

const records = new Map<number, PeerRecord>();
let identityPromise: Promise<string> | null = null;
let stateCache: { at: number; promise: Promise<MeshState> } | null = null;

/**
 * Loaded on demand, the monitor model itself depends on this module
 * @returns Monitor model
 */
function getMonitorModel() {
    return require("../model/monitor");
}

/**
 * Get the permanent id of this server, created on first use
 * @returns Node id
 */
export function getNodeId(): Promise<string> {
    identityPromise ??= (async () => {
        let id = await Settings.get("meshNodeId");
        if (!id) {
            id = randomUUID();
            await Settings.set("meshNodeId", id, "mesh");
        }
        return id;
    })().catch((e) => {
        identityPromise = null;
        throw e;
    });
    return identityPromise;
}

/**
 * Get the name this server shows to the others
 * @returns Name
 */
export async function getNodeName(): Promise<string> {
    return (await Settings.get("meshNodeName")) || os.hostname();
}

/**
 * Get the shared key
 * @returns Key, or null when the mesh is not set up
 */
export async function getMeshKey(): Promise<string | null> {
    const key = await Settings.get("meshKey");
    return typeof key === "string" && key.length >= MIN_KEY_LENGTH ? key : null;
}

/**
 * Get the shared key or fail with a readable message
 * @returns Key
 */
async function requireMeshKey(): Promise<string> {
    const key = await getMeshKey();
    if (!key) {
        throw new Error("The mesh key is not set, see Settings > Servers");
    }
    return key;
}

/**
 * Save the name and key of this server
 * @param name Display name
 * @param key Shared key, empty to leave the mesh
 * @param sharePages Check the pages of the other servers, and let them check ours
 */
export async function saveMeshSettings(name: unknown, key: unknown, sharePages: boolean): Promise<void> {
    const cleanName = String(name ?? "")
        .trim()
        .slice(0, 100);
    const cleanKey = String(key ?? "").trim();
    if (cleanKey && cleanKey.length < MIN_KEY_LENGTH) {
        throw new Error(`The mesh key must have at least ${MIN_KEY_LENGTH} characters`);
    }
    await Settings.set("meshNodeName", cleanName, "mesh");
    await Settings.set("meshKey", cleanKey, "mesh");
    await Settings.set("meshSharePages", sharePages, "mesh");
    stateCache = null;
    if (!sharePages) {
        await removePeerPages();
    }
}

/**
 * Get what is known about a peer, from the database after a restart
 * @param monitorId Monitor id
 * @returns Record, changes to it are kept in memory
 */
async function getRecord(monitorId: number): Promise<PeerRecord> {
    const existing = records.get(monitorId);
    if (existing) {
        return existing;
    }

    const row = await R.getRow("SELECT * FROM mesh_peer_state WHERE monitor_id = ?", [monitorId]);
    let snapshot: MeshState | null = null;
    if (row?.snapshot) {
        try {
            snapshot = stateSchema.parse(JSON.parse(row.snapshot));
        } catch (e) {
            log.warn("mesh", `Ignoring the stored data of peer #${monitorId}: ${(e as Error).message}`);
        }
    }

    // Another caller may have loaded it in the meantime
    const loaded = records.get(monitorId);
    if (loaded) {
        return loaded;
    }

    const record: PeerRecord = {
        nodeId: row?.node_id ?? null,
        snapshot,
        receivedAt: row?.received_at ? Number(row.received_at) : null,
        alerted: Boolean(row?.alerted),
        incident: Boolean(row?.alerted),
        waitedChecks: 0,
        savedAt: 0,
    };
    records.set(monitorId, record);
    return record;
}

/**
 * Write a record to the database
 * @param monitorId Monitor id
 * @param record Record to store
 */
async function saveRecord(monitorId: number, record: PeerRecord): Promise<void> {
    const bean = (await R.findOne("mesh_peer_state", " monitor_id = ? ", [monitorId])) || R.dispense("mesh_peer_state");
    bean.monitor_id = monitorId;
    bean.node_id = record.nodeId;
    bean.snapshot = record.snapshot ? JSON.stringify(record.snapshot) : null;
    bean.received_at = record.receivedAt;
    bean.alerted = record.alerted;
    await R.store(bean);
    record.savedAt = Date.now();
}

/**
 * Get every monitor of this server with its latest heartbeat
 * @returns Rows
 */
async function getMonitorRows(): Promise<MonitorRow[]> {
    // One index lookup per monitor, a GROUP BY would scan the whole heartbeat table
    return (await R.getAll(
        `SELECT m.id, m.name, m.type, m.url, m.active, m.\`interval\`, m.ignore_tls, m.config,
                h.status, h.ping, h.msg, h.time
         FROM monitor m
         LEFT JOIN heartbeat h ON h.id = (
             SELECT latest.id FROM heartbeat latest
             WHERE latest.monitor_id = m.id
             ORDER BY latest.time DESC LIMIT 1
         )
         ORDER BY m.name`
    )) as unknown as MonitorRow[];
}

/**
 * Get the active checks of other servers
 * @returns Rows of the mesh-peer monitors
 */
async function getActivePeers(): Promise<Array<{ id: number; url: string; ignore_tls: number }>> {
    return (await R.getAll("SELECT id, url, ignore_tls FROM monitor WHERE type = ? AND active = 1", [
        MESH_PEER_TYPE,
    ])) as unknown as Array<{ id: number; url: string; ignore_tls: number }>;
}

/**
 * Heartbeat part shared with the other servers
 * @param row Monitor row
 * @returns Beat fields
 */
function toBeatFields(row: MonitorRow) {
    return {
        status: row.status ?? null,
        ping: row.ping === null || row.ping === undefined ? null : Number(row.ping),
        msg: String(row.msg ?? "").slice(0, MAX_MSG_LENGTH),
        time: row.time ? String(row.time) : null,
    };
}

/**
 * Collect the data of this server
 * @returns State
 */
async function buildState(): Promise<MeshState> {
    const rows = await getMonitorRows();
    const stats = MonitorStats.getCached(rows.map((row) => row.id));
    const peers: PeerLink[] = [];
    const monitors: MeshState["monitors"] = [];
    const pageChecks: PageCheckResult[] = [];

    for (const row of rows) {
        const common = { name: row.name, active: Boolean(row.active), ...toBeatFields(row) };
        const link = parsePageLink(row.config);
        if (link) {
            // Belongs to another server, only our result is of interest
            const { name: _name, ...result } = common;
            pageChecks.push({ ...result, ownerId: link.nodeId, monitorId: link.monitorId });
            continue;
        }
        if (row.type === MESH_PEER_TYPE) {
            peers.push({ ...common, nodeId: (await getRecord(row.id)).nodeId, url: row.url ?? "" });
        } else {
            // Names and results only. What the others need to check a page is in `pages`.
            monitors.push({ ...common, id: row.id, type: row.type, uptime24: stats[row.id]?.uptime24 ?? null });
        }
    }

    return {
        nodeId: await getNodeId(),
        name: await getNodeName(),
        version: checkVersion.version,
        peers,
        monitors,
        pages: (await getSharedPages()) satisfies MeshPage[],
        pageChecks,
    };
}

/**
 * Get the data of this server, shared between requests for a few seconds
 * @returns State
 */
export function getState(): Promise<MeshState> {
    if (!stateCache || Date.now() - stateCache.at > STATE_CACHE_MS) {
        const promise = buildState();
        stateCache = { at: Date.now(), promise };
        promise.catch(() => {
            stateCache = null;
        });
    }
    return stateCache.promise;
}

/**
 * Fetch the data of a peer
 * @param target Peer to call
 * @param timeoutMs Time limit
 * @returns State of the peer
 */
export async function fetchPeerState(target: MeshTarget, timeoutMs: number): Promise<MeshState> {
    const state = stateSchema.parse(await callPeer(await requireMeshKey(), target, "state", {}, timeoutMs));
    if (state.nodeId === (await getNodeId())) {
        throw new Error("This URL points to this server itself, or to a copy of its database");
    }
    return state;
}

/**
 * Regular check of a peer, which also brings its data
 * @param monitor mesh-peer monitor
 * @returns Name, version and response time of the peer
 */
export async function checkPeer(monitor: PeerMonitor) {
    const target = { url: monitor.url, ignoreTls: monitor.getIgnoreTls() };
    const startTime = Date.now();
    const state = await fetchPeerState(target, Math.min(Math.max(monitor.timeout, 1), 30) * 1000);
    const ping = Date.now() - startTime;

    const record = await getRecord(monitor.id);
    const isNewIdentity = record.nodeId !== state.nodeId;
    record.nodeId = state.nodeId;
    record.snapshot = state;
    record.receivedAt = Date.now();
    if (isNewIdentity || Date.now() - record.savedAt > SNAPSHOT_SAVE_INTERVAL_MS) {
        await saveRecord(monitor.id, record);
    }

    // In the background, adding many pages takes longer than a check should
    syncPeerPages(monitor.id, state, state.pages).catch((e) => {
        log.error("mesh", `[${monitor.name}] Failed to update its pages: ${e.message}`);
    });

    return { name: state.name, version: state.version, ping };
}

/**
 * Compare two peer URLs
 * @param a First URL
 * @param b Second URL
 * @returns True if both are valid and equal
 */
function isSameUrl(a: string, b: string): boolean {
    try {
        return normalizePeerUrl(a) === normalizePeerUrl(b);
    } catch (_) {
        return false;
    }
}

/**
 * Check a server right now because another server asks for a second opinion
 * @param nodeId Id of the server in question, empty if the caller never reached it
 * @param url URL the caller uses for it
 * @returns What this server sees
 */
export async function observe(nodeId: string, url: string): Promise<Observation> {
    const self = { nodeId: await getNodeId(), name: await getNodeName() };
    const Monitor = getMonitorModel();

    for (const peer of await getActivePeers()) {
        const record = await getRecord(peer.id);
        const isMatch = nodeId && record.nodeId ? record.nodeId === nodeId : isSameUrl(peer.url, url);
        if (!isMatch) {
            continue;
        }
        if (await Monitor.isUnderMaintenance(peer.id)) {
            break;
        }

        let down = false;
        try {
            const target = { url: peer.url, ignoreTls: Boolean(peer.ignore_tls) };
            pingSchema.parse(await callPeer(await requireMeshKey(), target, "ping", {}, PROBE_TIMEOUT_MS));
        } catch (_) {
            down = true;
        }

        return {
            ...self,
            observes: true,
            down,
            canNotify: (await Monitor.getNotificationList({ id: peer.id })).length > 0,
            alerted: record.alerted,
        };
    }

    return { ...self, observes: false };
}

/**
 * Ask every other server for its opinion about a peer
 * @param monitor Peer in question
 * @param record What is known about it
 * @returns Votes of the servers that answered and watch it too
 */
async function collectVotes(monitor: PeerMonitor, record: PeerRecord): Promise<Vote[]> {
    const key = await requireMeshKey();
    const others = (await getActivePeers()).filter((peer) => peer.id !== monitor.id);

    const answers = await Promise.allSettled(
        others.map(async (peer) =>
            observationSchema.parse(
                await callPeer(
                    key,
                    { url: peer.url, ignoreTls: Boolean(peer.ignore_tls) },
                    "observe",
                    { node: record.nodeId ?? "", url: monitor.url },
                    OBSERVE_TIMEOUT_MS
                )
            )
        )
    );

    const votes: Vote[] = [];
    for (const answer of answers) {
        // An unreachable server has no vote
        if (answer.status === "fulfilled" && answer.value.observes) {
            const { nodeId, name, down, canNotify, alerted } = answer.value;
            votes.push({ nodeId, name, down: down === true, canNotify: canNotify === true, alerted: alerted === true });
        }
    }
    return votes;
}

/**
 * Send an up or down notification for a peer
 * @param monitor Peer
 * @param status UP or DOWN
 * @param msg Message
 * @returns False if every notification failed
 */
async function notify(monitor: PeerMonitor, status: number, msg: string): Promise<boolean> {
    const bean = R.dispense("heartbeat");
    bean.monitor_id = monitor.id;
    bean.time = R.isoDateTimeMillis(dayjs.utc());
    bean.status = status;
    bean.msg = msg;
    return await getMonitorModel().sendNotification(false, monitor, bean);
}

/**
 * Decide after each check of a peer whether an alert is due.
 * Replaces the normal notifications of a monitor, which only know one point of view.
 * @param monitor Peer that was checked
 * @param beat Result of the check
 */
export async function handlePeerBeat(monitor: PeerMonitor, beat: Beat): Promise<void> {
    if (beat.status !== UP && beat.status !== DOWN) {
        return;
    }

    const record = await getRecord(monitor.id);
    if (beat.status === UP && !record.incident) {
        return;
    }

    const selfId = await getNodeId();
    const result = tally([
        {
            nodeId: selfId,
            name: await getNodeName(),
            down: beat.status === DOWN,
            canNotify: (await getMonitorModel().getNotificationList(monitor)).length > 0,
            alerted: record.alerted,
        },
        ...(await collectVotes(monitor, record)),
    ]);
    const summary = `${result.down.length}/${result.total}`;

    if (result.isDown) {
        record.incident = true;
        const action = decideDownAction(selfId, result, record.waitedChecks);
        if (action === "wait") {
            record.waitedChecks++;
        } else if (action === "send") {
            const names = result.down.map((vote) => vote.name).join(", ");
            log.warn("mesh", `[${monitor.name}] is down, confirmed by ${summary} servers`);
            const reason = beat.status === DOWN ? beat.msg : "Not reachable from the other servers";
            if (await notify(monitor, DOWN, `${reason} (seen down by ${summary} servers: ${names})`)) {
                record.alerted = true;
                await saveRecord(monitor.id, record);
            }
        }
        return;
    }

    if (!record.incident) {
        log.warn("mesh", `[${monitor.name}] is unreachable from here, but only ${summary} servers see it down`);
        return;
    }

    if (record.alerted) {
        const up = `${result.total - result.down.length}/${result.total}`;
        if (!(await notify(monitor, UP, `Reachable again (seen up by ${up} servers)`))) {
            // Try again after the next check
            return;
        }
        record.alerted = false;
        await saveRecord(monitor.id, record);
    }
    record.incident = false;
    record.waitedChecks = 0;
}

/**
 * Is this server the one that alerted about a peer?
 * @param monitorId Monitor id
 * @returns True if it did, so it also sends the reminders
 */
export async function hasAlerted(monitorId: number): Promise<boolean> {
    return (await getRecord(monitorId)).alerted;
}

export type NodeStatus = "up" | "partial" | "down" | "maintenance" | "unknown";

export interface Observer {
    nodeId: string;
    name: string;
    status: number | null;
    ping: number | null;
    msg: string;
    time: string | null;
}

/** Monitor of a node, with the results of the other servers that check it too */
export type OverviewMonitor = MeshState["monitors"][number] & { checks: Observer[] };

export interface OverviewNode {
    key: string;
    nodeId: string | null;
    name: string;
    self: boolean;
    /** Monitor on this server that checks the node, null if there is none */
    monitorId: number | null;
    version: string | null;
    status: NodeStatus;
    observers: Observer[];
    monitors: OverviewMonitor[];
    /** When the monitors were received (ms), null for this server */
    receivedAt: number | null;
    /** The monitors are old, the node does not answer at the moment */
    stale: boolean;
}

/**
 * Combine the opinions of all servers about one node
 * @param observers Opinions
 * @returns Overall status
 */
export function combineStatus(observers: Array<Pick<Observer, "status">>): NodeStatus {
    const up = observers.filter((observer) => observer.status === UP).length;
    const down = observers.filter((observer) => observer.status === DOWN).length;
    if (up + down === 0) {
        return observers.some((observer) => observer.status === MAINTENANCE) ? "maintenance" : "unknown";
    }
    if (down === 0) {
        return "up";
    }
    return down > up ? "down" : "partial";
}

/**
 * Consolidated view of all servers and their monitors
 * @returns This server first, then the others by name
 */
export async function getOverview(): Promise<OverviewNode[]> {
    const own = await getState();
    const rows = (await getMonitorRows()).filter((row) => row.type === MESH_PEER_TYPE);
    const nodes: OverviewNode[] = [
        {
            key: own.nodeId,
            nodeId: own.nodeId,
            name: own.name,
            self: true,
            monitorId: null,
            version: own.version,
            status: "up",
            observers: [],
            monitors: own.monitors.map((monitor) => ({ ...monitor, checks: [] })),
            receivedAt: null,
            stale: false,
        },
    ];
    const urls = new Map<OverviewNode, string>();
    const liveStates: MeshState[] = [];

    for (const row of rows) {
        const record = await getRecord(row.id);
        const maxAge = Math.max(row.interval * 3, 90) * 1000;
        const isLive =
            Boolean(row.active) &&
            row.status === UP &&
            record.receivedAt !== null &&
            Date.now() - record.receivedAt < maxAge;
        if (isLive && record.snapshot) {
            liveStates.push(record.snapshot);
        }
        const node: OverviewNode = {
            key: record.nodeId ?? `monitor-${row.id}`,
            nodeId: record.nodeId,
            name: record.snapshot?.name || row.name,
            self: false,
            monitorId: row.id,
            version: record.snapshot?.version ?? null,
            status: "unknown",
            observers: row.active ? [{ nodeId: own.nodeId, name: own.name, ...toBeatFields(row) }] : [],
            monitors: (record.snapshot?.monitors ?? []).map((monitor) => ({ ...monitor, checks: [] })),
            receivedAt: record.receivedAt,
            stale: !isLive,
        };
        urls.set(node, row.url ?? "");
        nodes.push(node);
    }

    // Only servers that answer right now have a say
    for (const state of liveStates) {
        for (const peer of state.peers) {
            if (!peer.active) {
                continue;
            }
            let node = nodes.find((candidate) =>
                candidate.nodeId && peer.nodeId
                    ? candidate.nodeId === peer.nodeId
                    : isSameUrl(urls.get(candidate) ?? "", peer.url)
            );
            if (!node) {
                node = {
                    key: peer.nodeId ?? peer.url,
                    nodeId: peer.nodeId,
                    name: peer.name,
                    self: false,
                    monitorId: null,
                    version: null,
                    status: "unknown",
                    observers: [],
                    monitors: [],
                    receivedAt: null,
                    stale: true,
                };
                urls.set(node, peer.url);
                nodes.push(node);
            }
            node.observers.push({
                nodeId: state.nodeId,
                name: state.name,
                status: peer.status,
                ping: peer.ping,
                msg: peer.msg,
                time: peer.time,
            });
        }
    }

    const monitorsByOwner = new Map<string, OverviewMonitor>();
    for (const node of nodes) {
        for (const monitor of node.monitors) {
            monitorsByOwner.set(`${node.nodeId}/${monitor.id}`, monitor);
        }
    }
    for (const state of [own, ...liveStates]) {
        for (const { ownerId, monitorId, active, ...result } of state.pageChecks) {
            if (active) {
                monitorsByOwner
                    .get(`${ownerId}/${monitorId}`)
                    ?.checks.push({ nodeId: state.nodeId, name: state.name, ...result });
            }
        }
    }

    for (const node of nodes) {
        // This server answers the request, so it is up no matter what the others see
        node.status = node.self
            ? node.observers.some((observer) => observer.status === DOWN)
                ? "partial"
                : "up"
            : combineStatus(node.observers);
    }

    const [self, ...others] = nodes;
    return [self, ...others.sort((a, b) => a.name.localeCompare(b.name))];
}

/**
 * Get the peers for the settings page
 * @returns Peers with their latest result
 */
export async function listPeers() {
    const rows = (await getMonitorRows()).filter((row) => row.type === MESH_PEER_TYPE);
    const selfId = await getNodeId();
    return await Promise.all(
        rows.map(async (row) => {
            const record = await getRecord(row.id);
            return {
                id: row.id,
                name: row.name,
                url: row.url,
                active: Boolean(row.active),
                status: row.status ?? null,
                msg: row.msg ?? "",
                hasNotification: (await getMonitorModel().getNotificationList(row)).length > 0,
                // Null until the peer was reached once
                watchesBack: record.snapshot
                    ? record.snapshot.peers.some((peer) => peer.nodeId === selfId && peer.active)
                    : null,
            };
        })
    );
}

/**
 * Create the monitor that watches a new peer
 * @param input Name, URL and TLS option from the settings page
 * @param userId User who adds it
 * @returns Id of the new monitor
 */
export async function addPeer(input: Record<string, unknown>, userId: unknown): Promise<number> {
    await requireMeshKey();
    const url = normalizePeerUrl(input?.url);
    const existing = await R.getAll("SELECT url FROM monitor WHERE type = ?", [MESH_PEER_TYPE]);
    if (existing.some((row) => isSameUrl(String(row.url), url))) {
        throw new Error("This server is already in the list");
    }

    const bean = R.dispense("monitor");
    bean.name =
        String(input?.name ?? "")
            .trim()
            .slice(0, 150) || new URL(url).host;
    bean.type = MESH_PEER_TYPE;
    bean.url = url;
    bean.interval = 30;
    bean.retryInterval = 20;
    bean.maxretries = 1;
    bean.timeout = 10;
    bean.ignoreTls = input?.ignoreTls === true;
    bean.accepted_statuscodes_json = JSON.stringify(["200-299"]);
    bean.user_id = userId;
    (bean as unknown as { validate(): void }).validate();
    await R.store(bean);

    // Same as a monitor added by hand: default notifications are switched on
    for (const notification of await R.getAll("SELECT id FROM notification WHERE is_default = 1")) {
        const relation = R.dispense("monitor_notification");
        relation.monitor_id = bean.id;
        relation.notification_id = notification.id;
        await R.store(relation);
    }

    await MonitorStats.initialize(bean.id);
    stateCache = null;
    return bean.id;
}

export { isPageSharingEnabled };
