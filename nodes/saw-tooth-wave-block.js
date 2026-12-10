module.exports = function(RED) {
    const utils = require('./utils')(RED);

    function SawToothWaveBlockNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        const engine = utils.createWaveEngine(node, config, utils.waveShapes.sawtooth);
        node._waveEngine = engine;

        node.on("input", function(msg, send, done) {
            send = send || function() { node.send.apply(node, arguments); };

            if (!msg) {
                utils.setStatusError(node, "invalid message");
                if (done) done();
                return;
            }

            if (msg.hasOwnProperty("context")) {
                engine.handleContext(msg, send, done);
                return;
            }

            engine.tick(msg, send);
            if (done) done();
        });

        node.on("close", function(done) {
            done();
        });
    }

    RED.nodes.registerType("saw-tooth-wave-block", SawToothWaveBlockNode);
};