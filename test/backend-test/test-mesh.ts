import { after, before, describe, test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { io, type Socket } from "socket.io-client";
import type { OverviewNode } from "../../server/mesh/mesh";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const username = "meshadmin";
const password = "Kuma-Test-8f4Q2xR9p";
const key = "mesh-test-key-mesh-test-key-mesh-test-key";
const names = ["alpha", "beta", "gamma"];

interface Node {
    name: string;
    port: number;
    url: string;
    child: ChildProcess;
    socket: Socket;
}

interface Alert {
    from: string;
    about: string;
    status: number;
    msg: string;
}

const nodes: Node[] = [];
const alerts: Alert[] = [];
let webhook: http.Server;
let webhookUrl: string;
/** Loopback pages are not shared, so these are served on a real address of this machine */
let pageServer: http.Server;
let pageUrl: string;
let failingPath = "";
/** Link from alpha to gamma, so it can be cut without stopping gamma */
let link: net.Server;
let linkSockets: net.Socket[] = [];
let linkPort: number;

/**
 * Listen on a free port
 * @param server Server to start
 * @param port Port, 0 for a free one
 * @returns Port
 */
async function listen(server: net.Server, port = 0): Promise<number> {
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    return (server.address() as net.AddressInfo).port;
}

/**
 * Get a free port
 * @returns Port
 */
async function freePort(): Promise<number> {
    const server = net.createServer();
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve));
    return port;
}

/**
 * Wait until a condition is true
 * @param description Used in the error
 * @param condition Condition to poll
 * @param timeoutMs Time limit
 */
async function until(description: string, condition: () => Promise<boolean> | boolean, timeoutMs = 60000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await condition()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Timeout: ${description}`);
}

/**
 * Data directory of a server
 * @param name Server name
 * @returns Path
 */
function dataDir(name: string): string {
    return path.join(root, `data/test-mesh-${name}`);
}

/**
 * Start the process of a server
 * @param name Server name
 * @param port Port
 * @returns Process
 */
async function startProcess(name: string, port: number): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["--import=tsx", "server/server.js"], {
        cwd: root,
        env: {
            ...process.env,
            NODE_ENV: "development",
            DATA_DIR: dataDir(name),
            UPTIME_KUMA_HOST: "127.0.0.1",
            UPTIME_KUMA_PORT: String(port),
            UPTIME_KUMA_DB_TYPE: "sqlite",
            UPTIME_KUMA_DISABLE_LEAK_PWD_CHECK: "1",
            UK_INITIAL_ADMIN_USERNAME: username,
            UK_INITIAL_ADMIN_PASSWORD: password,
        },
        stdio: "ignore",
    });
    await until(`${name} starts`, async () => {
        try {
            return (await fetch(`http://127.0.0.1:${port}/api/entry-page`)).ok;
        } catch (_) {
            return false;
        }
    });
    return child;
}

/**
 * Stop a server process
 * @param child Process
 */
async function stopProcess(child: ChildProcess) {
    if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await exited;
    }
}

/**
 * Open a logged in socket
 * @param url Server URL
 * @returns Socket
 */
async function connect(url: string): Promise<Socket> {
    const response = await fetch(`${url}/api/auth/sign-in/username`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
    });
    assert.strictEqual(response.status, 200);
    const cookie = response.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
    const socket = io(url, { transports: ["websocket"], extraHeaders: { cookie } });
    await new Promise((resolve) => socket.once("monitorList", resolve));
    return socket;
}

/**
 * Send an event and expect success
 * @param node Server
 * @param event Event name
 * @param args Arguments
 * @returns Response
 */
async function call(node: Node, event: string, ...args: unknown[]) {
    const response = await node.socket.timeout(20000).emitWithAck(event, ...args);
    assert.strictEqual(response.ok, true, `${event}: ${response.msg}`);
    return response;
}

/**
 * Get what a server knows about another
 * @param viewer Server to ask
 * @param name Name of the other server
 * @returns Node of the overview
 */
async function view(viewer: Node, name: string): Promise<OverviewNode | undefined> {
    const { nodes: list } = await call(viewer, "getMeshOverview", {});
    return list.find((node: OverviewNode) => node.name === name);
}

/**
 * Settings of a page monitor, as the edit form sends them
 * @param name Name
 * @param url URL
 * @param overrides Changed fields
 * @returns Monitor
 */
function pageMonitor(name: string, url: string, overrides = {}) {
    return {
        type: "http",
        name,
        url,
        method: "GET",
        interval: 1,
        retryInterval: 1,
        resendInterval: 0,
        maxretries: 0,
        timeout: 5,
        maxredirects: 10,
        accepted_statuscodes: ["200-299"],
        conditions: [],
        kafkaProducerBrokers: [],
        kafkaProducerSaslOptions: {},
        rabbitmqNodes: [],
        notificationIDList: {},
        ...overrides,
    };
}

/**
 * Get the names of all page monitors of a server
 * @param node Server
 * @returns Ids by name
 */
async function listPages(node: Node): Promise<Map<string, number>> {
    const list = new Promise<Record<string, { id: number; name: string; type: string }>>((resolve) => {
        node.socket.once("monitorList", resolve);
    });
    await call(node, "getMonitorList");
    return new Map(
        Object.values(await list)
            .filter((monitor) => monitor.type === "http" && monitor.name.startsWith("page"))
            .map((monitor) => [monitor.name, monitor.id])
    );
}

/** Wait for more checks, so a wrong or second alert had its chance */
const settle = () => new Promise((resolve) => setTimeout(resolve, 8000));

describe("mesh of three servers", { timeout: 300000 }, () => {
    before(async () => {
        webhook = http.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
                if (request.method === "POST") {
                    const data = JSON.parse(body);
                    alerts.push({
                        from: request.url!.slice(1),
                        about: data.monitor.name,
                        status: data.heartbeat.status,
                        msg: data.msg,
                    });
                }
                response.end("OK");
            });
        });
        webhookUrl = `http://127.0.0.1:${await listen(webhook)}`;

        await Promise.all(
            names.map(async (name, index) => {
                fs.rmSync(dataDir(name), { recursive: true, force: true });
                const port = await freePort();
                const url = `http://127.0.0.1:${port}`;
                const child = await startProcess(name, port);
                nodes[index] = { name, port, url, child, socket: await connect(url) };
            })
        );

        link = net.createServer((client) => {
            const upstream = net.connect(nodes[2].port, "127.0.0.1");
            linkSockets.push(client);
            client.on("error", () => upstream.destroy());
            upstream.on("error", () => client.destroy());
            client.pipe(upstream).pipe(client);
        });
        linkPort = await listen(link);

        for (const node of nodes) {
            await call(node, "saveMeshSettings", { name: node.name, key });
            await call(
                node,
                "addNotification",
                {
                    name: "hook",
                    type: "webhook",
                    webhookURL: `${webhookUrl}/${node.name}`,
                    httpMethod: "post",
                    webhookContentType: "json",
                    isDefault: true,
                },
                null
            );
        }

        for (const node of nodes) {
            for (const peer of nodes.filter((other) => other !== node)) {
                const url = node.name === "alpha" && peer.name === "gamma" ? `http://127.0.0.1:${linkPort}` : peer.url;
                const { monitorID } = await call(node, "addMeshPeer", { name: peer.name, url });
                // Check every second to keep the test short
                const { monitor } = await call(node, "getMonitor", monitorID);
                await call(node, "editMonitor", { ...monitor, interval: 1, retryInterval: 1, timeout: 5 });
            }
        }
    });

    after(async () => {
        for (const node of nodes) {
            node?.socket.disconnect();
            if (node) {
                await stopProcess(node.child);
            }
        }
        linkSockets.forEach((socket) => socket.destroy());
        link?.close();
        webhook?.closeAllConnections();
        webhook?.close();
        pageServer?.closeAllConnections();
        pageServer?.close();
        for (const name of names) {
            fs.rmSync(dataDir(name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    });

    test("only answers requests signed with the key", async () => {
        for (const endpoint of ["state", "ping", "observe"]) {
            assert.strictEqual((await fetch(`${nodes[0].url}/api/mesh/${endpoint}`)).status, 401);
        }
    });

    test("refuses to watch itself", async () => {
        const response = await nodes[0].socket.emitWithAck("testMeshPeer", { url: nodes[0].url });
        assert.strictEqual(response.ok, false);
        assert.match(response.msg, /this server itself/);
    });

    test("every server shows all servers and their monitors", async () => {
        const beta = nodes[1];
        const { monitor } = await call(beta, "getMonitor", 1);
        const secretUrl = `${webhookUrl}/secret-path`;
        await call(beta, "add", pageMonitor("shop", secretUrl));
        assert.strictEqual(monitor.type, "mesh-peer");

        for (const node of nodes) {
            await until(`${node.name} sees everything`, async () => {
                const list = await Promise.all(names.map((name) => view(node, name)));
                return (
                    list.every((entry) => entry?.status === "up" && entry.observers.length === 2) &&
                    list[1]!.monitors.some((shared) => shared.name === "shop" && shared.status === 1)
                );
            });
        }

        const { nodes: overview } = await call(nodes[0], "getMeshOverview", {});
        assert.strictEqual(overview.length, 3);
        assert.ok(!JSON.stringify(overview).includes("secret-path"), "monitor URLs stay on their server");
        assert.deepStrictEqual(alerts, []);
    });

    test("every server also checks the pages of the others", async (t) => {
        const address = Object.values(os.networkInterfaces())
            .flat()
            .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
        if (!address) {
            t.skip("needs a network address other than loopback");
            return;
        }
        pageServer = http.createServer((request, response) => {
            response.statusCode = failingPath && request.url === failingPath ? 500 : 200;
            response.end("OK");
        });
        await new Promise<void>((resolve) => pageServer.listen(0, address, resolve));
        pageUrl = `http://${address}:${(pageServer.address() as net.AddressInfo).port}`;

        const ids: Record<string, number> = {};
        for (const [index, count] of [4, 2, 1].entries()) {
            for (let i = 1; i <= count; i++) {
                const name = `page-${names[index]}-${i}`;
                ids[name] = (await call(nodes[index], "add", pageMonitor(name, `${pageUrl}/${name}`))).monitorID;
            }
        }
        await call(
            nodes[0],
            "add",
            pageMonitor("page-private", `${pageUrl}/private`, {
                authMethod: "basic",
                basic_auth_user: "u",
                basic_auth_pass: "p",
            })
        );

        // 4 + 2 + 1 everywhere, and the page with a login only on its own server
        await until("all pages are everywhere", async () => {
            const sizes = await Promise.all(nodes.map(async (node) => (await listPages(node)).size));
            return sizes[0] === 8 && sizes[1] === 7 && sizes[2] === 7;
        });
        await settle();
        assert.deepStrictEqual(
            await Promise.all(nodes.map(async (node) => (await listPages(node)).size)),
            [8, 7, 7],
            "copies are not copied again"
        );

        // The overview lists a page once, with the results of the others
        await until("the results are shared", async () => {
            const page = (await view(nodes[2], "alpha"))?.monitors.find((entry) => entry.name === "page-alpha-1");
            return page?.checks.length === 2 && page.checks.every((check) => check.status === 1);
        });
        const { nodes: overview } = await call(nodes[1], "getMeshOverview", {});
        const all = overview.flatMap((node: OverviewNode) => node.monitors.map((monitor) => monitor.name));
        assert.strictEqual(all.filter((name: string) => name === "page-alpha-1").length, 1);
        assert.ok(!all.some((name: string) => name.includes("(")));

        // Copies do not notify, so a broken page is not reported three times
        const copyId = (await listPages(nodes[1])).get("page-alpha-1 (alpha)")!;
        const { monitor: copy } = await call(nodes[1], "getMonitor", copyId);
        assert.deepStrictEqual(copy.notificationIDList, {});
        failingPath = "/page-alpha-1";
        await until("the others see the broken page", async () => {
            const page = (await view(nodes[1], "alpha"))?.monitors.find((entry) => entry.name === "page-alpha-1");
            return page?.checks.length === 2 && page.checks.every((check) => check.status === 0);
        });
        failingPath = "";

        // Deleting a copy is refused, a local change to the check is undone
        const refused = await nodes[1].socket.emitWithAck("deleteMonitor", copyId, false);
        assert.match(refused.msg, /belongs to alpha/);
        await call(nodes[1], "editMonitor", { ...copy, url: `${pageUrl}/changed` });
        await until("the local change is undone", async () => {
            return (await call(nodes[1], "getMonitor", copyId)).monitor.url === `${pageUrl}/page-alpha-1`;
        });

        // Changes, pauses and deletions of the owner arrive
        const { monitor: original } = await call(nodes[0], "getMonitor", ids["page-alpha-1"]);
        await call(nodes[0], "editMonitor", { ...original, name: "page-renamed" });
        await call(nodes[0], "pauseMonitor", ids["page-alpha-2"]);
        await call(nodes[0], "deleteMonitor", ids["page-alpha-3"], false);
        await until("the changes arrive", async () => {
            const pages = await listPages(nodes[1]);
            const pausedId = pages.get("page-alpha-2 (alpha)")!;
            return (
                pages.get("page-renamed (alpha)") === copyId &&
                !pages.has("page-alpha-3 (alpha)") &&
                (await call(nodes[1], "getMonitor", pausedId)).monitor.active === false
            );
        });

        // A local pause survives further checks
        await call(nodes[1], "pauseMonitor", copyId);
        await settle();
        assert.strictEqual((await call(nodes[1], "getMonitor", copyId)).monitor.active, false);

        // Switched off on gamma: it checks its own page only, and nobody else checks that one
        await call(nodes[2], "saveMeshSettings", { name: "gamma", key, sharePages: false });
        await until("gamma is on its own", async () => {
            const sizes = await Promise.all(nodes.map(async (node) => (await listPages(node)).size));
            return sizes[0] === 6 && sizes[1] === 5 && sizes[2] === 1;
        });
        assert.strictEqual((await call(nodes[2], "getMeshSettings", {})).sharePages, false);
        await call(nodes[2], "saveMeshSettings", { name: "gamma", key, sharePages: true });
        await until("gamma is back", async () => (await listPages(nodes[2])).size === 6);
        assert.deepStrictEqual(alerts, []);
    });

    test("a single broken link does not alert", async () => {
        link.close();
        linkSockets.forEach((socket) => socket.destroy());
        linkSockets = [];

        await until("alpha sees gamma as partly reachable", async () => {
            return (await view(nodes[0], "gamma"))?.status === "partial";
        });
        await settle();
        assert.deepStrictEqual(alerts, []);

        await listen(link, linkPort);
        await until("the link is back", async () => (await view(nodes[0], "gamma"))?.status === "up");
        assert.deepStrictEqual(alerts, []);
    });

    test("a dead server causes one alert and one recovery", async () => {
        const beta = nodes[1];
        beta.socket.disconnect();
        await stopProcess(beta.child);

        await until("the alert arrives", () => alerts.length > 0);
        await settle();
        assert.strictEqual(alerts.length, 1, JSON.stringify(alerts));
        assert.strictEqual(alerts[0].about, "beta");
        assert.strictEqual(alerts[0].status, 0);
        assert.match(alerts[0].msg, /seen down by 2\/2 servers/);

        // The last known results stay visible
        for (const viewer of [nodes[0], nodes[2]]) {
            const entry = (await view(viewer, "beta"))!;
            assert.strictEqual(entry.status, "down");
            assert.strictEqual(entry.stale, true);
            assert.ok(entry.monitors.some((monitor) => monitor.name === "shop"));

            // Its pages are still checked by the two servers that are left
            if (pageUrl) {
                const page = entry.monitors.find((monitor) => monitor.name === "page-beta-1")!;
                assert.deepStrictEqual(
                    page.checks.map((check) => check.status),
                    [1, 1]
                );
            }
        }

        beta.child = await startProcess(beta.name, beta.port);
        await until("the recovery arrives", () => alerts.length > 1);
        await settle();
        assert.strictEqual(alerts.length, 2, JSON.stringify(alerts));
        assert.strictEqual(alerts[1].about, "beta");
        assert.strictEqual(alerts[1].status, 1);
        assert.strictEqual(alerts[1].from, alerts[0].from);
    });
});
