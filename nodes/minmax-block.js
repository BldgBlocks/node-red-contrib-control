module.exports = function(RED) {
    const utils = require('./utils')(RED);

    function MinMaxBlockNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.mode = ["min", "max", "minmax", "select-min", "select-max", "minimum", "maximum"].includes(config.mode) ? config.mode : "minmax";
        node.isSelector = ["select-min", "select-max", "minimum", "maximum"].includes(node.mode);
        node.selectorMode = ["select-max", "maximum"].includes(node.mode) ? "maximum" : "minimum";
        const initialSlots = utils.validateSlotCount(config.slots);
        node.slots = Math.max(2, Math.min(initialSlots.valid ? initialSlots.slots : 2, utils.MAX_SLOTS));
        node.inputs = Array(node.slots).fill(null);
        node.operationMode = config.operationMode === "map" ? "map" : "context";
        node.outputProperty = typeof config.outputProperty === "string" && config.outputProperty.trim() ? config.outputProperty.trim() : "payload";
        node.mappings = Array.isArray(config.mappings) ? config.mappings.filter(mapping => {
            return mapping && typeof mapping.property === "string" && mapping.property.trim() &&
                utils.validateSlotIndex(`in${mapping.input}`, node.slots).valid;
        }) : [];
        node.min = parseFloat(config.min);
        node.max = parseFloat(config.max);
        node.isBusy = false;

        let lastOutput = null;

        utils.setStatusOK(node, node.isSelector ? `${node.selectorMode}: ${node.slots} inputs` : `${node.mode}: ${node.min} to ${node.max}`);

        node.on("input", async function(msg, send, done) {
            send = send || function() { node.send.apply(node, arguments); };

            if (!msg) {
                utils.setStatusError(node, "invalid message");
                if (done) done();
                return;
            }

            try {
                if (node.isBusy) {
                    utils.setStatusBusy(node, "busy - dropped msg");
                    if (done) done();
                    return;
                }
                node.isBusy = true;
                if (!node.isSelector && node.mode !== "max" && utils.requiresEvaluation(config.minType)) {
                    const evaluatedMin = await utils.evaluateNodeProperty(config.min, config.minType, node, msg);
                    const numericMin = parseFloat(evaluatedMin);
                    if (!isNaN(numericMin)) node.min = numericMin;
                }
                if (!node.isSelector && node.mode !== "min" && utils.requiresEvaluation(config.maxType)) {
                    const evaluatedMax = await utils.evaluateNodeProperty(config.max, config.maxType, node, msg);
                    const numericMax = parseFloat(evaluatedMax);
                    if (!isNaN(numericMax)) node.max = numericMax;
                }
            } catch (err) {
                node.error(`Error evaluating limits: ${err.message}`);
                if (done) done();
                return;
            } finally {
                node.isBusy = false;
            }

            if (!node.isSelector && ((node.mode !== "max" && isNaN(node.min)) ||
                (node.mode !== "min" && isNaN(node.max)) ||
                (node.mode === "minmax" && node.min > node.max))) {
                utils.setStatusError(node, "invalid min/max");
                if (done) done();
                return;
            }

            if (node.isSelector) {
                let updated = false;
                if (node.operationMode === "map") {
                    node.mappings.forEach(mapping => {
                        const value = RED.util.getMessageProperty(msg, mapping.property);
                        if (value === undefined) return;
                        const numericValue = utils.validateNumericPayload(value);
                        if (!numericValue.valid) {
                            utils.setStatusError(node, `invalid ${mapping.property}`);
                            return;
                        }
                        node.inputs[mapping.input - 1] = numericValue.value;
                        updated = true;
                    });
                    if (!updated) {
                        utils.setStatusWarn(node, "no mapped properties found");
                        if (done) done();
                        return;
                    }
                } else {
                    if (!msg.hasOwnProperty("context") || !msg.hasOwnProperty("payload")) {
                        utils.setStatusError(node, !msg.hasOwnProperty("context") ? "missing context" : "missing payload");
                        if (done) done();
                        return;
                    }
                    const slot = utils.validateSlotIndex(msg.context, node.slots);
                    if (!slot.valid) {
                        utils.setStatusWarn(node, "unknown context");
                        if (done) done();
                        return;
                    }
                    const numericValue = utils.validateNumericPayload(msg.payload);
                    if (!numericValue.valid) {
                        utils.setStatusError(node, numericValue.error);
                        if (done) done();
                        return;
                    }
                    node.inputs[slot.index - 1] = numericValue.value;
                }

                const initializedInputs = node.inputs.filter(value => value !== null);
                const output = node.selectorMode === "maximum" ? Math.max(...initializedInputs) : Math.min(...initializedInputs);
                const statusText = `[${node.inputs.map(value => value === null ? "-" : value).join(", ")}] -> ${output}`;
                if (lastOutput === output) utils.setStatusUnchanged(node, statusText);
                else utils.setStatusChanged(node, statusText);
                lastOutput = output;
                const outputMessage = {};
                RED.util.setMessageProperty(outputMessage, node.outputProperty, output, true);
                send(outputMessage);
                if (done) done();
                return;
            }

            if (msg.hasOwnProperty("context")) {
                if (!msg.hasOwnProperty("payload")) {
                    utils.setStatusError(node, "missing payload for min/max");
                    if (done) done();
                    return;
                }
                const isMinContext = msg.context === "min" || msg.context === "minimum";
                const isMaxContext = msg.context === "max" || msg.context === "maximum";
                if ((!isMinContext && !isMaxContext && msg.context !== "setpoint") ||
                    (isMinContext && node.mode === "max") ||
                    (isMaxContext && node.mode === "min")) {
                    utils.setStatusWarn(node, "unknown context");
                    if (done) done();
                    return;
                }
                const limit = utils.validateNumericPayload(msg.payload);
                if (!limit.valid) {
                    utils.setStatusError(node, "invalid min/max");
                } else if (isMinContext || (msg.context === "setpoint" && node.mode === "min")) {
                    if (node.mode === "minmax" && limit.value > node.max) {
                        utils.setStatusError(node, "minimum exceeds maximum");
                    } else {
                        node.min = limit.value;
                        utils.setStatusOK(node, `min: ${node.min}`);
                    }
                } else if (isMaxContext || (msg.context === "setpoint" && node.mode === "max")) {
                    if (node.mode === "minmax" && limit.value < node.min) {
                        utils.setStatusError(node, "maximum below minimum");
                    } else {
                        node.max = limit.value;
                        utils.setStatusOK(node, `max: ${node.max}`);
                    }
                } else {
                    utils.setStatusWarn(node, "setpoint requires min or max mode");
                }
                if (done) done();
                return;
            }

            if (!msg.hasOwnProperty("payload")) {
                utils.setStatusError(node, "missing payload");
                if (done) done();
                return;
            }

            const input = utils.validateNumericPayload(msg.payload);
            if (!input.valid) {
                utils.setStatusError(node, input.error);
                if (done) done();
                return;
            }

            let output = input.value;
            if (node.mode !== "max") output = Math.max(output, node.min);
            if (node.mode !== "min") output = Math.min(output, node.max);
            const statusText = `in: ${input.value.toFixed(2)}, min: ${node.min.toFixed(2)}, max: ${node.max.toFixed(2)}, out: ${output.toFixed(2)}`;
            if (lastOutput === output) {
                utils.setStatusUnchanged(node, statusText);
            } else {
                utils.setStatusChanged(node, statusText);
            }
            lastOutput = output;
            msg.payload = output;
            send(msg);

            if (done) done();
        });

        node.on("close", function(done) {
            done();
        });
    }

    RED.nodes.registerType("minmax-block", MinMaxBlockNode);
};