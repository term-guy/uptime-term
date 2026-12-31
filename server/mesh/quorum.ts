/** What one server says about the server being judged */
export interface Vote {
    nodeId: string;
    name: string;
    down: boolean;
    /** The voter has at least one notification set up for this server */
    canNotify: boolean;
    /** The voter already sent the down alert */
    alerted: boolean;
}

/** Checks a server waits for the chosen sender before it alerts by itself */
export const MAX_WAITED_CHECKS = 2;

export interface Tally {
    down: Vote[];
    total: number;
    /** More than half of the servers that answered see it down */
    isDown: boolean;
}

/**
 * Count the votes, one per server
 * @param votes Votes of every server that answered, including this one
 * @returns Result
 */
export function tally(votes: Vote[]): Tally {
    const unique = [...new Map(votes.map((vote) => [vote.nodeId, vote])).values()];
    const down = unique.filter((vote) => vote.down);
    return {
        down,
        total: unique.length,
        isDown: down.length * 2 > unique.length,
    };
}

export type DownAction = "send" | "wait" | "none";

/**
 * Decide who sends the alert for a server that is confirmed down.
 * Every server picks the same sender without talking to each other: the lowest
 * node id that sees it down and has a notification.
 * @param selfId Node id of this server
 * @param result Counted votes
 * @param waitedChecks Checks already spent waiting for the chosen sender
 * @returns What this server should do
 */
export function decideDownAction(selfId: string, result: Tally, waitedChecks: number): DownAction {
    if (result.down.some((vote) => vote.alerted)) {
        return "none";
    }
    const candidates = result.down
        .filter((vote) => vote.canNotify)
        .map((vote) => vote.nodeId)
        .sort();
    if (!candidates.includes(selfId)) {
        return "none";
    }
    if (candidates[0] === selfId || waitedChecks >= MAX_WAITED_CHECKS) {
        return "send";
    }
    return "wait";
}
