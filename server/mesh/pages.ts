import { R } from "redbean-node";
import { z } from "zod";
import { log, sleep } from "../../src/util";
import { Settings } from "../settings";
import { MonitorStats } from "../monitor-stats";
import { socketRoom } from "../heartbeat-emit";

/** Monitor types that count as a page */
const PAGE_TYPES = ["http", "keyword", "json-query"] as const;

/** Key in the monitor config that marks a copy of a page of another server */
const LINK_KEY = "meshPage";

/** Pause between new checks, so they do not all start at the same moment */
const START_DELAY_MS = 300;

/** SQLite and MariaDB return booleans as 0 and 1 */
const flag = z.union([z.boolean(), z.number()]).nullable().transform(Boolean);

/** Columns of the `monitor` table that define how a page is checked */
const checkSchema = z.object({
    type: z.enum(PAGE_TYPES),
    url: z.string().max(4000).refine(isShareableUrl),
    // Anything else could change data on the page, once per server
    method: z
        .string()
        .transform((method) => method.toUpperCase())
        .pipe(z.enum(["GET", "HEAD"])),
    interval: z.number().int().positive(),
    retry_interval: z.number().int().positive(),
    maxretries: z.number().int().nonnegative(),
    timeout: z.number().nonnegative(),
    maxredirects: z.number().int().nonnegative(),
    accepted_statuscodes_json: z.string().refine(isStringArrayJson),
    keyword: z.string().nullable(),
    invert_keyword: flag,
    json_path: z.string().nullable(),
    json_path_operator: z.string().nullable(),
    expected_value: z.string().nullable(),
    ignore_tls: flag,
    upside_down: flag,
    cache_bust: flag,
    ip_family: z.string().nullable(),
    retry_only_on_status_code_failure: flag,
});

const pageSchema = z.object({
    id: z.number().int(),
    name: z.string(),
    active: z.boolean(),
    check: checkSchema,
});

type PageCheck = z.infer<typeof checkSchema>;
export type MeshPage = z.infer<typeof pageSchema>;

const linkSchema = z.object({
    /** mesh-peer monitor the page came through */
    peerId: z.number(),
    /** Node id and name of the server that owns the page */
    nodeId: z.string(),
    ownerName: z.string(),
    /** Monitor id on that server */
    monitorId: z.number(),
    /** Last known state there, a local pause stays until this changes */
    ownerActive: z.boolean(),
});

/** Link from a local copy to the original page */
export type PageLink = z.infer<typeof linkSchema>;

interface PageCopy {
    id: number;
    row: Record<string, unknown>;
    link: PageLink;
}

/** Changes run one after another, a peer may be removed while its pages are being added */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Run a change after all earlier ones
 * @param task Change to run
 * @returns Result of the task
 */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
}

/**
 * Loaded on demand, these modules depend on this one
 * @returns Monitor model and server
 */
function getServer() {
    return {
        Monitor: require("../model/monitor"),
        server: require("../uptime-kuma-server").UptimeKumaServer.getInstance(),
    };
}

/**
 * Can other servers check this URL, and may they see it?
 * @param input Page URL
 * @returns False for other protocols, embedded credentials and names that only mean something locally
 */
export function isShareableUrl(input: unknown): boolean {
    let url: URL;
    try {
        url = new URL(String(input));
    } catch (_) {
        return false;
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        return false;
    }
    const host = url.hostname.replace(/\.$/, "");
    if (host.startsWith("[")) {
        return host !== "[::1]" && host !== "[::]" && !host.startsWith("[::ffff:7f");
    }
    // Names without a dot are Docker services or hosts file entries
    return (
        host.includes(".") &&
        !host.startsWith("127.") &&
        host !== "0.0.0.0" &&
        !host.endsWith(".localhost") &&
        !host.endsWith(".docker.internal")
    );
}

/**
 * Is this the JSON of a list of strings?
 * @param json Value to check
 * @returns True if it is
 */
function isStringArrayJson(json: string): boolean {
    try {
        return z.array(z.string()).safeParse(JSON.parse(json)).success;
    } catch (_) {
        return false;
    }
}

/**
 * Read the link of a copied page
 * @param config Raw `config` column
 * @returns Link, or null for a monitor that belongs to this server
 */
export function parsePageLink(config: unknown): PageLink | null {
    try {
        const parsed = typeof config === "string" ? JSON.parse(config) : config;
        return linkSchema.safeParse(parsed?.[LINK_KEY]).data ?? null;
    } catch (_) {
        return null;
    }
}

/**
 * Create the shared form of a monitor
 * @param row Row of the `monitor` table
 * @returns Page, or null if it has to stay on this server
 */
export function toSharedPage(row: Record<string, unknown>): MeshPage | null {
    // Everything that may hold a secret or only exists on this server
    const headers = String(row.headers ?? "").trim();
    if (
        parsePageLink(row.config) ||
        row.auth_method ||
        row.proxy_id ||
        String(row.body ?? "").trim() ||
        (headers && headers.replace(/\s/g, "") !== "{}")
    ) {
        return null;
    }
    const check = checkSchema.safeParse(row);
    return check.success
        ? { id: Number(row.id), name: String(row.name ?? ""), active: Boolean(row.active), check: check.data }
        : null;
}

/**
 * Do the servers check each other's pages? On unless it was switched off.
 * @returns Setting
 */
export async function isPageSharingEnabled(): Promise<boolean> {
    return (await Settings.get("meshSharePages")) !== false;
}

/**
 * Get the pages of this server that the others should check too
 * @returns Pages
 */
export async function getSharedPages(): Promise<MeshPage[]> {
    if (!(await isPageSharingEnabled())) {
        return [];
    }
    const rows = await R.getAll(`SELECT * FROM monitor WHERE type IN (${PAGE_TYPES.map(() => "?").join(",")})`, [
        ...PAGE_TYPES,
    ]);
    return rows.map((row) => toSharedPage(row)).filter((page) => page !== null);
}

/**
 * Get the local copies of pages of other servers
 * @returns Copies
 */
async function getCopies(): Promise<PageCopy[]> {
    const rows = await R.getAll("SELECT * FROM monitor WHERE config LIKE ?", [`%"${LINK_KEY}"%`]);
    return rows.flatMap((row) => {
        const link = parsePageLink(row.config);
        return link ? [{ id: Number(row.id), row, link }] : [];
    });
}

/**
 * Show a new or changed monitor on open dashboards
 * @param monitorId Monitor id
 */
async function announce(monitorId: number): Promise<void> {
    const { server } = getServer();
    server.io.to(socketRoom).emit("updateMonitorIntoList", await server.getMonitorJSONList(monitorId));
}

/**
 * Stop the running check of a monitor
 * @param monitorId Monitor id
 */
async function stopCheck(monitorId: number): Promise<void> {
    const running = getServer().server.monitorList[monitorId];
    if (running) {
        await running.stop();
        running.active = 0;
    }
}

/**
 * Start a monitor with its current settings
 * @param monitorId Monitor id
 */
async function startCheck(monitorId: number): Promise<void> {
    const { server } = getServer();
    await stopCheck(monitorId);
    const bean = await R.findOne("monitor", " id = ? ", [monitorId]);
    if (bean) {
        server.monitorList[monitorId] = bean;
        await (bean as unknown as { start(io: unknown): Promise<void> }).start(server.io);
    }
}

/**
 * Delete a copy and its history
 * @param copy Copy to delete
 */
async function removeCopy(copy: PageCopy): Promise<void> {
    const { Monitor, server } = getServer();
    await Monitor.deleteMonitor(copy.id);
    server.io.to(socketRoom).emit("deleteMonitorFromList", copy.id);
}

/**
 * Write the settings of a page into a monitor and validate it
 * @param bean Monitor bean
 * @param name Monitor name
 * @param check How the page is checked
 * @param link Link to the original
 */
async function storeCopy(
    bean: ReturnType<typeof R.dispense>,
    name: string,
    check: PageCheck,
    link: PageLink
): Promise<void> {
    Object.assign(bean, check);
    bean.name = name;
    const monitor = bean as unknown as { setConfigValue(key: string, value: unknown): void; validate(): void };
    monitor.setConfigValue(LINK_KEY, link);
    monitor.validate();
    await R.store(bean);
}

/**
 * Update a copy after a change on the server that owns the page.
 * Notifications, tags, group and a local pause are not touched.
 * @param copy Local copy
 * @param page Current page
 * @param name Name of the copy
 * @param link Current link
 */
async function updateCopy(copy: PageCopy, page: MeshPage, name: string, link: PageLink): Promise<void> {
    const current = checkSchema.safeParse(copy.row);
    const isSameCheck = current.success && JSON.stringify(current.data) === JSON.stringify(page.check);
    const isSameLink = JSON.stringify(copy.link) === JSON.stringify(link);
    if (isSameCheck && isSameLink && copy.row.name === name) {
        return;
    }

    const bean = await R.findOne("monitor", " id = ? ", [copy.id]);
    if (!bean) {
        return;
    }
    if (copy.link.ownerActive !== page.active) {
        bean.active = page.active;
    }
    await storeCopy(bean, name, page.check, link);

    if (bean.active) {
        await startCheck(copy.id);
    } else {
        await stopCheck(copy.id);
    }
    await announce(copy.id);
}

/**
 * Add a page of another server to this one
 * @param page Page
 * @param name Name of the copy
 * @param link Link to the original
 * @param userId Owner of the new monitor
 */
async function createCopy(page: MeshPage, name: string, link: PageLink, userId: unknown): Promise<void> {
    const bean = R.dispense("monitor");
    bean.user_id = userId;
    bean.active = page.active;
    // The owner reports these, once is enough
    bean.expiry_notification = false;
    bean.domain_expiry_notification = false;
    await storeCopy(bean, name, page.check, link);
    await MonitorStats.initialize(bean.id);
    await announce(bean.id);
    if (page.active) {
        await startCheck(bean.id);
        await sleep(START_DELAY_MS);
    }
}

/**
 * Make the copies of a peer's pages match what the peer reports
 * @param peerId mesh-peer monitor
 * @param owner Node id and name of the peer
 * @param owner.nodeId Node id
 * @param owner.name Name
 * @param rawPages Pages as received
 */
export function syncPeerPages(
    peerId: number,
    owner: { nodeId: string; name: string },
    rawPages: unknown[]
): Promise<void> {
    return enqueue(async () => {
        const peer = await R.getRow("SELECT user_id FROM monitor WHERE id = ?", [peerId]);
        const wanted = new Map<number, MeshPage>();
        if (peer && (await isPageSharingEnabled())) {
            for (const raw of rawPages) {
                const page = pageSchema.safeParse(raw);
                if (page.success) {
                    wanted.set(page.data.id, page.data);
                } else {
                    log.warn("mesh", `Ignoring an unsupported page of ${owner.name}`);
                }
            }
        }

        const existing = new Map<number, PageCopy>();
        for (const copy of (await getCopies()).filter((candidate) => candidate.link.peerId === peerId)) {
            const { nodeId, monitorId } = copy.link;
            if (nodeId === owner.nodeId && wanted.has(monitorId) && !existing.has(monitorId)) {
                existing.set(monitorId, copy);
            } else {
                await removeCopy(copy);
            }
        }

        for (const page of wanted.values()) {
            const suffix = ` (${owner.name})`.slice(0, 60);
            const name = page.name.slice(0, 150 - suffix.length) + suffix;
            const link: PageLink = {
                peerId,
                nodeId: owner.nodeId,
                ownerName: owner.name,
                monitorId: page.id,
                ownerActive: page.active,
            };
            const copy = existing.get(page.id);
            try {
                if (copy) {
                    await updateCopy(copy, page, name, link);
                } else {
                    await createCopy(page, name, link, peer!.user_id);
                }
            } catch (e) {
                log.error("mesh", `Failed to add the page ${name}: ${(e as Error).message}`);
            }
        }
    });
}

/**
 * Delete the copied pages of one peer, or of all
 * @param peerId mesh-peer monitor, omit for all
 */
export function removePeerPages(peerId?: number): Promise<void> {
    return enqueue(async () => {
        for (const copy of await getCopies()) {
            if (peerId === undefined || copy.link.peerId === peerId) {
                await removeCopy(copy);
            }
        }
    });
}
