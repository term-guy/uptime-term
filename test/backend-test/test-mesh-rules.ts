import { describe, test } from "node:test";
import assert from "node:assert";
import { decideDownAction, MAX_WAITED_CHECKS, tally, type Vote } from "../../server/mesh/quorum";
import {
    HEADER_SIGNATURE,
    MAX_CLOCK_SKEW_MS,
    normalizePeerUrl,
    signRequest,
    verifyRequest,
} from "../../server/mesh/protocol";
import { isShareableUrl, parsePageLink, toSharedPage } from "../../server/mesh/pages";
import { combineStatus } from "../../server/mesh/mesh";
import { DOWN, MAINTENANCE, UP } from "../../src/util";

const key = "k".repeat(32);

/**
 * Create a vote
 * @param nodeId Voter
 * @param overrides Changed fields
 * @returns Vote
 */
function vote(nodeId: string, overrides: Partial<Vote> = {}): Vote {
    return { nodeId, name: nodeId, down: true, canNotify: true, alerted: false, ...overrides };
}

describe("mesh majority", () => {
    test("needs more than half of the servers that answered", () => {
        assert.strictEqual(tally([vote("a")]).isDown, true);
        assert.strictEqual(tally([vote("a"), vote("b", { down: false })]).isDown, false);
        assert.strictEqual(tally([vote("a"), vote("b"), vote("c", { down: false })]).isDown, true);
    });

    test("counts a server once", () => {
        assert.strictEqual(tally([vote("a"), vote("a"), vote("b", { down: false })]).isDown, false);
    });
});

describe("mesh alert sender", () => {
    test("exactly one server sends", () => {
        const result = tally([vote("b"), vote("a"), vote("c")]);
        assert.strictEqual(decideDownAction("a", result, 0), "send");
        assert.strictEqual(decideDownAction("b", result, 0), "wait");
        assert.strictEqual(decideDownAction("c", result, 0), "wait");
    });

    test("skips servers without a notification", () => {
        const result = tally([vote("a", { canNotify: false }), vote("b")]);
        assert.strictEqual(decideDownAction("a", result, 99), "none");
        assert.strictEqual(decideDownAction("b", result, 0), "send");
    });

    test("another server takes over when the chosen one stays silent", () => {
        const result = tally([vote("a"), vote("b")]);
        assert.strictEqual(decideDownAction("b", result, MAX_WAITED_CHECKS), "send");
    });

    test("nobody sends twice", () => {
        const result = tally([vote("a"), vote("b", { alerted: true })]);
        assert.strictEqual(decideDownAction("a", result, 99), "none");
    });
});

describe("mesh overall status", () => {
    test("combines the opinions", () => {
        assert.strictEqual(combineStatus([]), "unknown");
        assert.strictEqual(combineStatus([{ status: UP }, { status: UP }]), "up");
        assert.strictEqual(combineStatus([{ status: UP }, { status: DOWN }]), "partial");
        assert.strictEqual(combineStatus([{ status: DOWN }, { status: DOWN }]), "down");
        assert.strictEqual(combineStatus([{ status: MAINTENANCE }]), "maintenance");
    });
});

describe("mesh request signature", () => {
    test("accepts a request signed with the same key", () => {
        assert.strictEqual(verifyRequest(key, "observe", "node=a", signRequest(key, "observe", "node=a")), null);
    });

    test("rejects another key, endpoint, query or no signature", () => {
        const headers = signRequest(key, "observe", "node=a");
        assert.match(verifyRequest("x".repeat(32), "observe", "node=a", headers)!, /keys do not match/);
        assert.match(verifyRequest(key, "state", "node=a", headers)!, /keys do not match/);
        assert.match(verifyRequest(key, "observe", "node=b", headers)!, /keys do not match/);
        assert.match(verifyRequest(key, "observe", "node=a", { ...headers, [HEADER_SIGNATURE]: undefined })!, /keys/);
        assert.match(verifyRequest(key, "observe", "node=a", {})!, /keys do not match/);
    });

    test("rejects an old request", () => {
        const headers = signRequest(key, "state", "", Date.now() - MAX_CLOCK_SKEW_MS - 1000);
        assert.match(verifyRequest(key, "state", "", headers)!, /clocks/);
    });
});

describe("normalizePeerUrl()", () => {
    test("brings URLs into one form", () => {
        assert.strictEqual(normalizePeerUrl(" https://A.example.com/kuma/ "), "https://a.example.com/kuma");
        assert.strictEqual(normalizePeerUrl("http://a.example.com:3001"), "http://a.example.com:3001");
    });

    test("rejects anything but plain http(s) URLs", () => {
        for (const url of ["", "server2", "ftp://a.example.com", "https://user:pass@a.example.com"]) {
            assert.throws(() => normalizePeerUrl(url));
        }
    });
});

describe("mesh pages", () => {
    const row = {
        id: 1,
        name: "Shop",
        active: 1,
        type: "http",
        url: "https://shop.example.com/",
        method: "get",
        interval: 60,
        retry_interval: 60,
        maxretries: 0,
        timeout: 48,
        maxredirects: 10,
        accepted_statuscodes_json: '["200-299"]',
        keyword: null,
        invert_keyword: 0,
        json_path: null,
        json_path_operator: null,
        expected_value: null,
        ignore_tls: 0,
        upside_down: 0,
        cache_bust: 0,
        ip_family: null,
        retry_only_on_status_code_failure: 0,
        config: "{}",
    };

    test("shares a plain page", () => {
        assert.strictEqual(toSharedPage(row)?.check.method, "GET");
        assert.ok(toSharedPage({ ...row, headers: "{ }", body: "", auth_method: "" }));
    });

    test("keeps everything with a possible secret or side effect", () => {
        for (const change of [
            { auth_method: "basic" },
            { headers: '{"X-Token":"abc"}' },
            { body: "{}" },
            { proxy_id: 1 },
            { method: "POST" },
            { type: "ping" },
            { url: "https://user:pass@shop.example.com/" },
        ]) {
            assert.strictEqual(toSharedPage({ ...row, ...change }), null, JSON.stringify(change));
        }
        const leaked = toSharedPage({ ...row, basic_auth_pass: "leftover", bearer_token: "leftover" });
        assert.ok(!JSON.stringify(leaked).includes("leftover"));
    });

    test("does not pass on the page of another server", () => {
        const meshPage = { peerId: 1, nodeId: "a", ownerName: "a", monitorId: 2, ownerActive: true };
        const config = JSON.stringify({ meshPage });
        assert.deepStrictEqual(parsePageLink(config), meshPage);
        assert.strictEqual(toSharedPage({ ...row, config }), null);
    });

    test("does not share addresses that only work locally", () => {
        for (const host of [
            "localhost:3000",
            "127.0.0.1",
            "127.1",
            "[::1]",
            "web:80",
            "host.docker.internal",
            "a.localhost",
        ]) {
            assert.strictEqual(isShareableUrl(`http://${host}/`), false, host);
        }
        for (const host of ["example.com", "192.168.1.10:8080", "[2001:db8::1]"]) {
            assert.strictEqual(isShareableUrl(`http://${host}/`), true, host);
        }
    });
});
