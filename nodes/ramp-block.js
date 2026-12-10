module.exports = function(RED) {
    const utils = require('./utils')(RED);

    function RampBlockNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        // Runtime state
        node.currentValue = utils.num(config.startValue, 0);
        node.targetValue = utils.num(config.targetValue, 100);
        node.rate = utils.num(config.rate, 1); // units per second
        node.holdAtTarget = config.holdAtTarget === true;
        node.lastUpdate = utils.clock.now();
        node.lastInputMsg = null;
        node.updateTimer = null;

        // Validate configuration
        if (isNaN(node.currentValue) || !isFinite(node.currentValue)) {
            node.currentValue = 0;
            utils.setStatusError(node, "invalid startValue");
        }
        if (isNaN(node.targetValue) || !isFinite(node.targetValue)) {
            node.targetValue = 100;
            utils.setStatusError(node, "invalid targetValue");
        }
        if (isNaN(node.rate) || !isFinite(node.rate) || node.rate <= 0) {
            node.rate = 1;
            utils.setStatusError(node, "invalid rate");
        }

        function setStatus(prefix) {
            const text = `${node.currentValue.toFixed(2)} → ${node.targetValue.toFixed(2)} @ ${node.rate.toFixed(2)}/s`;
            if (prefix) {
                utils.setStatusOK(node, `${prefix} ${text}`);
            } else {
                utils.setStatusOK(node, text);
            }
        }

        setStatus();

        function updateOutput() {
            if (!node.lastInputMsg) return;

            const now = utils.clock.now();
            const elapsed = (now - node.lastUpdate) / 1000; // seconds
            const maxChange = node.rate * elapsed;

            let newValue = node.currentValue;
            if (node.currentValue < node.targetValue) {
                newValue = Math.min(node.currentValue + maxChange, node.targetValue);
            } else if (node.currentValue > node.targetValue) {
                newValue = Math.max(node.currentValue - maxChange, node.targetValue);
            }

            if (newValue !== node.currentValue) {
                node.currentValue = newValue;
                node.lastUpdate = now;
                const msg = RED.util.cloneMessage(node.lastInputMsg);
                msg.payload = node.currentValue;
                setStatus();
                node.send(msg);
            }
        }

        function startTimer() {
            if (node.updateTimer) utils.clock.clearInterval(node.updateTimer);
            // Update every 100ms while ramping
            node.updateTimer = utils.clock.setInterval(updateOutput, 100);
        }

        function stopTimer() {
            if (node.updateTimer) {
                utils.clock.clearInterval(node.updateTimer);
                node.updateTimer = null;
            }
        }

        node.on("input", function(msg, send, done) {
            send = send || function() { node.send.apply(node, arguments); };

            if (!msg) {
                utils.setStatusError(node, "invalid message");
                if (done) done();
                return;
            }

            // Handle context messages
            if (msg.hasOwnProperty("context")) {
                if (!msg.hasOwnProperty("payload")) {
                    utils.setStatusError(node, `missing payload for ${msg.context}`);
                    if (done) done();
                    return;
                }

                switch (msg.context) {
                    case "target": {
                        const target = parseFloat(msg.payload);
                        if (isNaN(target) || !isFinite(target)) {
                            utils.setStatusError(node, "invalid target");
                            if (done) done();
                            return;
                        }
                        node.targetValue = target;
                        setStatus("target updated");
                        startTimer();
                        break;
                    }
                    case "rate": {
                        const rate = parseFloat(msg.payload);
                        if (isNaN(rate) || !isFinite(rate) || rate <= 0) {
                            utils.setStatusError(node, "invalid rate");
                            if (done) done();
                            return;
                        }
                        node.rate = rate;
                        setStatus("rate updated");
                        break;
                    }
                    case "reset": {
                        const boolVal = utils.validateBoolean(msg.payload);
                        if (!boolVal.valid) {
                            utils.setStatusError(node, boolVal.error);
                            if (done) done();
                            return;
                        }
                        if (boolVal.value === true) {
                            node.currentValue = utils.num(config.startValue, 0);
                            node.lastUpdate = utils.clock.now();
                            stopTimer();
                            setStatus("reset");
                        }
                        break;
                    }
                    default:
                        utils.setStatusWarn(node, "unknown context");
                        if (done) done("Unknown context");
                        return;
                }
                if (done) done();
                return;
            }

            // Validate input payload
            if (typeof msg.payload !== "number" || isNaN(msg.payload) || !isFinite(msg.payload)) {
                utils.setStatusError(node, "invalid input");
                if (done) done();
                return;
            }

            // Input message sets the target
            node.targetValue = msg.payload;
            node.lastInputMsg = RED.util.cloneMessage(msg);
            setStatus("target updated");
            startTimer();

            if (done) done();
        });

        node.on("close", function(done) {
            stopTimer();
            done();
        });
    }

    RED.nodes.registerType("ramp-block", RampBlockNode);
};