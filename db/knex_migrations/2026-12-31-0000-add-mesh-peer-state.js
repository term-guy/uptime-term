exports.up = function (knex) {
    return knex.schema.createTable("mesh_peer_state", function (table) {
        table.increments("id");
        table
            .integer("monitor_id")
            .unsigned()
            .notNullable()
            .unique()
            .references("id")
            .inTable("monitor")
            .onDelete("CASCADE")
            .onUpdate("CASCADE");
        // Identity the peer reported, stays the same when its URL changes
        table.string("node_id", 64);
        // Last data received from the peer, shown while it is unreachable
        table.text("snapshot", "longtext");
        table.bigInteger("received_at");
        // This server sent the down alert, so it also owes the recovery
        table.boolean("alerted").notNullable().defaultTo(false);
    });
};

exports.down = function (knex) {
    return knex.schema.dropTable("mesh_peer_state");
};
