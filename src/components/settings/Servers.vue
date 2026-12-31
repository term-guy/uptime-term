<template>
    <div class="my-4">
        <p>{{ $t("meshDescription") }}</p>

        <form @submit.prevent="save">
            <div class="mb-3">
                <label for="mesh-name" class="form-label">{{ $t("meshServerName") }}</label>
                <input id="mesh-name" v-model="name" type="text" class="form-control" maxlength="100" required />
            </div>

            <div class="mb-3">
                <label class="form-label">{{ $t("meshKey") }}</label>
                <HiddenInput v-model="key" autocomplete="off" />
                <div class="form-text">{{ $t("meshKeyDescription") }}</div>
            </div>

            <div class="mb-3 form-check form-switch">
                <input id="mesh-share-pages" v-model="sharePages" type="checkbox" class="form-check-input" />
                <label for="mesh-share-pages" class="form-check-label">{{ $t("meshSharePages") }}</label>
                <div class="form-text">{{ $t("meshSharePagesDescription") }}</div>
            </div>

            <button type="submit" class="btn btn-primary me-2" :disabled="processing">{{ $t("Save") }}</button>
            <button v-if="!key" type="button" class="btn btn-normal" @click="generateKey">{{ $t("Generate") }}</button>
        </form>

        <template v-if="savedKey">
            <h5 class="my-4 settings-subheading">{{ $t("meshOtherServers") }}</h5>

            <p v-if="peers.length === 0">{{ $t("meshNoPeers") }}</p>

            <ul v-else class="list-group mb-3">
                <li v-for="peer in peers" :key="peer.id" class="list-group-item" data-testid="mesh-peer">
                    <div class="d-flex flex-wrap justify-content-between align-items-center">
                        <div>
                            <router-link :to="`/dashboard/${peer.id}`">{{ peer.name }}</router-link>
                            <div class="text-secondary">{{ peer.url }}</div>
                        </div>
                        <div>
                            <Status v-if="peer.active" :status="peer.status ?? -1" class="me-2" />
                            <span v-else class="badge rounded-pill bg-secondary me-2">
                                {{ $t("filterActivePaused") }}
                            </span>
                            <router-link :to="`/edit/${peer.id}`" class="btn btn-sm btn-normal me-2">
                                {{ $t("Edit") }}
                            </router-link>
                            <button type="button" class="btn btn-sm btn-danger" @click="confirmRemove(peer)">
                                {{ $t("Delete") }}
                            </button>
                        </div>
                    </div>
                    <div v-if="peer.active && peer.status !== null && peer.status !== 1" class="form-text">
                        {{ peer.msg }}
                    </div>
                    <div v-if="peer.watchesBack === false" class="form-text">{{ $t("meshNotWatchedBack") }}</div>
                    <div v-if="!peer.hasNotification" class="form-text">{{ $t("meshNoNotification") }}</div>
                </li>
            </ul>

            <form class="add-peer" @submit.prevent="add">
                <div class="mb-3">
                    <label for="mesh-peer-name" class="form-label">{{ $t("Friendly Name") }}</label>
                    <input
                        id="mesh-peer-name"
                        v-model="newPeer.name"
                        type="text"
                        class="form-control"
                        maxlength="150"
                        required
                    />
                </div>
                <div class="mb-3">
                    <label for="mesh-peer-url" class="form-label">{{ $t("URL") }}</label>
                    <input
                        id="mesh-peer-url"
                        v-model="newPeer.url"
                        type="url"
                        class="form-control"
                        pattern="https?://.+"
                        placeholder="https://server2.example.com"
                        required
                    />
                </div>
                <div class="mb-3 form-check">
                    <input
                        id="mesh-peer-ignore-tls"
                        v-model="newPeer.ignoreTls"
                        type="checkbox"
                        class="form-check-input"
                    />
                    <label for="mesh-peer-ignore-tls" class="form-check-label">
                        {{ $t("ignoreTLSErrorGeneral") }}
                    </label>
                </div>
                <button type="submit" class="btn btn-primary me-2" :disabled="processing">
                    {{ $t("meshAddServer") }}
                </button>
                <button type="button" class="btn btn-warning" :disabled="processing || !newPeer.url" @click="test">
                    {{ $t("Test") }}
                </button>
            </form>
        </template>

        <Confirm ref="confirmRemove" btn-style="btn-danger" :yes-text="$t('Yes')" :no-text="$t('No')" @yes="remove">
            {{ $t("meshRemoveMsg", [selectedPeer?.name]) }}
        </Confirm>
    </div>
</template>

<script>
import Confirm from "../Confirm.vue";
import HiddenInput from "../HiddenInput.vue";
import Status from "../Status.vue";

export default {
    components: {
        Confirm,
        HiddenInput,
        Status,
    },

    data() {
        return {
            name: "",
            key: "",
            savedKey: "",
            sharePages: true,
            peers: [],
            newPeer: this.emptyPeer(),
            selectedPeer: null,
            processing: false,
        };
    },

    mounted() {
        this.request("getMeshSettings", {}, (res) => {
            this.name = res.name;
            this.key = res.key;
            this.sharePages = res.sharePages;
            this.savedKey = res.key;
            this.peers = res.peers;
        });
    },

    methods: {
        /**
         * Blank form of a new server
         * @returns {object} Default values
         */
        emptyPeer() {
            return { name: "", url: "", ignoreTls: false };
        },

        /**
         * Send an event and show the error if it fails
         * @param {string} event Event name
         * @param {object} data Payload
         * @param {Function} onSuccess Called with the response
         * @returns {void}
         */
        request(event, data, onSuccess) {
            this.processing = true;
            this.$root.getSocket().emit(event, data, (res) => {
                this.processing = false;
                if (res.ok) {
                    onSuccess(res);
                } else {
                    this.$root.toastRes(res);
                }
            });
        },

        /**
         * Reload only the list, so unsaved input stays
         * @returns {void}
         */
        reloadPeers() {
            this.request("getMeshSettings", {}, (res) => {
                this.savedKey = res.key;
                this.peers = res.peers;
            });
        },

        /**
         * Create a random key in the browser
         * @returns {void}
         */
        generateKey() {
            const bytes = crypto.getRandomValues(new Uint8Array(32));
            this.key = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
        },

        save() {
            const data = { name: this.name, key: this.key, sharePages: this.sharePages };
            this.request("saveMeshSettings", data, (res) => {
                this.$root.toastRes(res);
                this.reloadPeers();
            });
        },

        test() {
            this.request("testMeshPeer", this.newPeer, (res) => this.$root.toastRes(res));
        },

        add() {
            this.request("addMeshPeer", this.newPeer, (res) => {
                this.$root.toastRes(res);
                this.newPeer = this.emptyPeer();
                this.reloadPeers();
            });
        },

        /**
         * Ask before a server is removed
         * @param {object} peer Server to remove
         * @returns {void}
         */
        confirmRemove(peer) {
            this.selectedPeer = peer;
            this.$refs.confirmRemove.show();
        },

        remove() {
            this.$root.getSocket().emit("deleteMonitor", this.selectedPeer.id, false, (res) => {
                this.$root.toastRes(res);
                this.reloadPeers();
            });
        },
    },
};
</script>

<style lang="scss" scoped>
.list-group {
    border-radius: 1rem;
}

.add-peer {
    max-width: 500px;
}
</style>
