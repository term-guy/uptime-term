const { MonitorType } = require("./monitor-type");
const { UP } = require("../../src/util");
const { MESH_PEER_TYPE, checkPeer } = require("../mesh/mesh");

/**
 * Watches another server of the mesh and fetches its results at the same time
 */
class MeshPeerMonitorType extends MonitorType {
    name = MESH_PEER_TYPE;

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        const { name, version, ping } = await checkPeer(monitor);
        heartbeat.status = UP;
        heartbeat.ping = ping;
        heartbeat.msg = `${name} (${version})`;
    }
}

module.exports = {
    MeshPeerMonitorType,
};
