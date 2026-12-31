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
