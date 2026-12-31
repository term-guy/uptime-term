<template>
    <transition name="slide-fade" appear>
        <div>
            <div class="d-flex align-items-center justify-content-between mb-3">
                <h1 class="mb-0">{{ $t("Servers") }}</h1>
                <router-link to="/settings/servers" class="btn btn-normal">
                    <font-awesome-icon icon="cog" />
                    {{ $t("Settings") }}
                </router-link>
            </div>

            <div v-if="errorMsg" class="alert alert-danger" role="alert">{{ errorMsg }}</div>

            <div v-if="loaded && !enabled" class="shadow-box big-padding text-center">
                <p>{{ $t("meshNotSetUp") }}</p>
                <router-link to="/settings/servers" class="btn btn-primary">{{ $t("meshSetUp") }}</router-link>
            </div>

            <template v-if="loaded && enabled">
                <!-- Who sees whom -->
                <div class="shadow-box mb-3 table-wrapper">
                    <table class="table table-borderless mb-0" data-testid="mesh-matrix">
                        <thead>
                            <tr>
                                <th>{{ $t("Server") }}</th>
                                <th>{{ $t("Status") }}</th>
                                <th v-for="observer in observers" :key="observer.nodeId">
                                    {{ $t("meshSeenBy", [observer.name]) }}
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="node in nodes" :key="node.key">
                                <td>
                                    <router-link v-if="node.monitorId" :to="`/dashboard/${node.monitorId}`">
                                        {{ node.name }}
                                    </router-link>
                                    <template v-else>{{ node.name }}</template>
                                    <span v-if="node.self" class="text-secondary ms-1">
                                        ({{ $t("meshThisServer") }})
                                    </span>
                                </td>
                                <td>
                                    <span class="badge rounded-pill" :class="statusClass(node.status)">
                                        {{ $t(statusText(node.status)) }}
                                    </span>
                                </td>
                                <td v-for="observer in observers" :key="observer.nodeId">
                                    <template v-if="opinion(node, observer.nodeId)">
                                        <span :title="opinion(node, observer.nodeId).msg">
                                            <Status :status="opinion(node, observer.nodeId).status ?? -1" />
                                        </span>
                                        <span
                                            v-if="opinion(node, observer.nodeId).ping !== null"
                                            class="text-secondary ms-2"
                                        >
                                            {{ Math.round(opinion(node, observer.nodeId).ping) }} ms
                                        </span>
                                    </template>
                                    <span v-else class="text-secondary">—</span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                <!-- Monitors of every server -->
                <div v-for="node in nodes" :key="node.key" class="shadow-box mb-3" data-testid="mesh-node">
                    <div class="d-flex flex-wrap align-items-center justify-content-between mb-2">
                        <h2 class="mb-0">{{ node.name }}</h2>
                        <span class="text-secondary">{{ summary(node) }}</span>
                    </div>

                    <div v-if="node.stale && node.receivedAt" class="alert alert-warning py-2" role="alert">
                        {{ $t("meshStale", [$root.datetime(new Date(node.receivedAt).toISOString())]) }}
                    </div>

                    <p v-if="node.monitors.length === 0" class="text-secondary mb-0">
                        {{ $t(node.self || node.receivedAt ? "meshNoMonitors" : "meshNoData") }}
                    </p>

                    <div v-else class="table-wrapper">
                        <table class="table table-borderless table-hover mb-0" :class="{ stale: node.stale }">
                            <thead>
                                <tr>
                                    <th>{{ $t("Name") }}</th>
                                    <th>{{ $t("Status") }}</th>
                                    <th v-if="hasChecks">{{ $t("meshCheckedBy") }}</th>
                                    <th>{{ $t("Uptime") }} (24h)</th>
                                    <th>{{ $t("Ping") }}</th>
                                    <th>{{ $t("DateTime") }}</th>
                                    <th>{{ $t("Message") }}</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="monitor in sortedMonitors(node)" :key="monitor.id">
                                    <td>
                                        <router-link v-if="node.self" :to="`/dashboard/${monitor.id}`">
                                            {{ monitor.name }}
                                        </router-link>
                                        <template v-else>{{ monitor.name }}</template>
                                    </td>
                                    <td>
                                        <Status v-if="monitor.active" :status="monitor.status ?? -1" />
                                        <span v-else class="badge rounded-pill bg-secondary">
                                            {{ $t("filterActivePaused") }}
                                        </span>
                                    </td>
                                    <td v-if="hasChecks">
                                        <span
                                            v-for="check in monitor.checks"
                                            :key="check.nodeId"
                                            class="badge rounded-pill me-1"
                                            :class="checkClass(check.status)"
                                            :title="check.msg"
                                        >
                                            {{ check.name }}
                                        </span>
                                        <span v-if="monitor.checks.length === 0" class="text-secondary">—</span>
                                    </td>
                                    <td>{{ percent(monitor.uptime24) }}</td>
                                    <td>{{ monitor.ping === null ? "—" : `${Math.round(monitor.ping)} ms` }}</td>
                                    <td><Datetime v-if="monitor.time" :value="monitor.time" /></td>
                                    <td class="message">{{ monitor.msg }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </template>
        </div>
    </transition>
</template>

<script>
import Status from "../components/Status.vue";
import Datetime from "../components/Datetime.vue";
import { DOWN, UP } from "../util.ts";

const REFRESH_INTERVAL_MS = 10 * 1000;

export default {
    components: {
        Status,
        Datetime,
    },

    data() {
        return {
            loaded: false,
            enabled: false,
            nodes: [],
            errorMsg: "",
            timer: null,
        };
    },

    computed: {
        /**
         * Servers that have an opinion about at least one other server
         * @returns {object[]} One entry per column
         */
        observers() {
            const list = new Map();
            for (const node of this.nodes) {
                for (const observer of node.observers) {
                    list.set(observer.nodeId, observer);
                }
            }
            return [...list.values()].sort((a, b) => a.name.localeCompare(b.name));
        },

        /**
         * Does any server check a page of another one?
         * @returns {boolean} True if the column is needed
         */
        hasChecks() {
            return this.nodes.some((node) => node.monitors.some((monitor) => monitor.checks.length > 0));
        },
    },

    mounted() {
        this.load();
        this.timer = setInterval(this.load, REFRESH_INTERVAL_MS);
    },

    beforeUnmount() {
        clearInterval(this.timer);
    },

    methods: {
        /**
         * Load the consolidated view
         * @returns {void}
         */
        load() {
            this.$root.getSocket().emit("getMeshOverview", {}, (res) => {
                if (!res.ok) {
                    this.errorMsg = res.msg;
                    return;
                }
                this.errorMsg = "";
                this.enabled = res.enabled;
                this.nodes = res.nodes;
                this.loaded = true;
            });
        },

        /**
         * What one server says about another
         * @param {object} node Server being watched
         * @param {string} observerId Node id of the watching server
         * @returns {object|undefined} Result of its check
         */
        opinion(node, observerId) {
            return node.observers.find((observer) => observer.nodeId === observerId);
        },

        /**
         * Badge color of an overall status
         * @param {string} status Overall status
         * @returns {string} CSS class
         */
        statusClass(status) {
            return {
                up: "bg-primary",
                partial: "bg-warning",
                down: "bg-danger",
                maintenance: "bg-maintenance",
                unknown: "bg-secondary",
            }[status];
        },

        /**
         * Badge color of the result of one check
         * @param {number|null} status Heartbeat status
         * @returns {string} CSS class
         */
        checkClass(status) {
            return ["bg-danger", "bg-primary", "bg-warning", "bg-maintenance"][status] ?? "bg-secondary";
        },

        /**
         * Translation key of an overall status
         * @param {string} status Overall status
         * @returns {string} Translation key
         */
        statusText(status) {
            return {
                up: "Up",
                partial: "meshPartial",
                down: "Down",
                maintenance: "statusMaintenance",
                unknown: "Unknown",
            }[status];
        },

        /**
         * Monitors with the failing ones first
         * @param {object} node Server
         * @returns {object[]} Sorted copy
         */
        sortedMonitors(node) {
            const rank = (monitor) => (monitor.active && monitor.status === DOWN ? 0 : 1);
            return [...node.monitors].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
        },

        /**
         * Short count of up and down monitors
         * @param {object} node Server
         * @returns {string} Text
         */
        summary(node) {
            const active = node.monitors.filter((monitor) => monitor.active);
            const up = active.filter((monitor) => monitor.status === UP).length;
            const down = active.filter((monitor) => monitor.status === DOWN).length;
            const text = `${this.$t("Up")}: ${up} · ${this.$t("Down")}: ${down}`;
            return node.version ? `${text} · ${node.version}` : text;
        },

        /**
         * Format an uptime ratio
         * @param {number|null} ratio 0 to 1
         * @returns {string} Percentage
         */
        percent(ratio) {
            return ratio === null ? "—" : `${Math.round(ratio * 10000) / 100}%`;
        },
    },
};
</script>

<style lang="scss" scoped>
.shadow-box {
    padding: 20px;
}

h2 {
    font-size: 1.25rem;
}

table {
    font-size: 14px;
}

.table-wrapper {
    overflow-x: auto;
}

.stale {
    opacity: 0.6;
}

.message {
    max-width: 320px;
    overflow-wrap: anywhere;
}
</style>
