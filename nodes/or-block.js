module.exports = function(RED) {
    const utils = require('./utils')(RED);

    function OrBlockNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        
        // Initialize state
        const initialSlots = utils.validateSlotCount(config.slots);
        node.slots = initialSlots.valid ? initialSlots.slots : 2;
        node.inputs = Array(node.slots).fill(false);
        node.operationMode = config.operationMode === "map" ? "map" : "context";
        node.outputProperty = typeof config.outputProperty === "string" && config.outputProperty.trim() ? config.outputProperty.trim() : "payload";
        node.mappings = Array.isArray(config.mappings) ? config.mappings.filter(mapping => {
            return mapping && typeof mapping.property === "string" && mapping.property.trim() &&
                utils.validateSlotIndex(`in${mapping.input}`, node.slots).valid;
        }) : [];

        utils.setStatusOK(node, `slots: ${node.slots}, mode: ${node.operationMode}`);

        // Initialize logic fields
        // Debounce: suppress consecutive identical outputs within this window.
        // 0 disables debouncing. Configurable via the editor field.
        node.debounceMs = utils.int(config.debounceMs, 500);
        let lastResult = null;
        let lastInputs = node.inputs.slice();
        let lastOutputTime = 0;           // Track last output timestamp for debounce
        let lastOutputValue = undefined;  // Track last output value for duplicate suppression

        node.on("input", function(msg, send, done) {
            send = send || function() { node.send.apply(node, arguments); };

            // Guard against invalid msg
            if (!msg) {
                utils.setStatusError(node, "invalid message");
                if (done) done();
                return;
            }

            let updated = false;
            if (node.operationMode === "map") {
                node.mappings.forEach(mapping => {
                    const value = RED.util.getMessageProperty(msg, mapping.property);
                    if (value !== undefined) {
                        const boolVal = utils.validateBoolean(value);
                        if (boolVal.valid) {
                            node.inputs[mapping.input - 1] = mapping.negate ? !boolVal.value : boolVal.value;
                            updated = true;
                        }
                    }
                });
                if (!updated) {
                    utils.setStatusWarn(node, "no mapped properties found");
                    if (done) done();
                    return;
                }
            } else {
                if (!msg.hasOwnProperty("context")) {
                    utils.setStatusError(node, "missing context");
                    if (done) done();
                    return;
                }
                if (!msg.hasOwnProperty("payload")) {
                    utils.setStatusError(node, "missing payload");
                    if (done) done();
                    return;
                }

                // Family-convention contexts: reset and slots
                if (msg.context === "reset") {
                    const boolVal = utils.validateBoolean(msg.payload);
                    if (!boolVal.valid) {
                        utils.setStatusError(node, boolVal.error);
                        if (done) done();
                        return;
                    }
                    if (boolVal.value === true) {
                        node.inputs = Array(node.slots).fill(false);
                        lastResult = null;
                        lastInputs = node.inputs.slice();
                        lastOutputTime = 0;
                        lastOutputValue = undefined;
                        utils.setStatusOK(node, "state reset");
                    }
                    if (done) done();
                    return;
                } else if (msg.context === "slots") {
                    const slotCheck = utils.validateSlotCount(msg.payload);
                    if (!slotCheck.valid) {
                        utils.setStatusError(node, slotCheck.error);
                        if (done) done();
                        return;
                    }
                    node.slots = slotCheck.slots;
                    node.inputs = Array(node.slots).fill(false);
                    lastResult = null;
                    lastInputs = node.inputs.slice();
                    lastOutputTime = 0;
                    lastOutputValue = undefined;
                    utils.setStatusOK(node, `slots: ${node.slots}`);
                    if (done) done();
                    return;
                }

                const slotVal = utils.validateSlotIndex(msg.context, node.slots);
                if (!slotVal.valid) {
                    utils.setStatusWarn(node, "unknown context");
                    if (done) done();
                    return;
                }
                const boolVal = utils.validateBoolean(msg.payload);
                if (!boolVal.valid) {
                    utils.setStatusError(node, boolVal.error);
                    if (done) done();
                    return;
                }
                node.inputs[slotVal.index - 1] = boolVal.value;
            }

            const result = node.inputs.some(v => v === true);
            const isUnchanged = result === lastResult && node.inputs.every((v, i) => v === lastInputs[i]);
            const statusText = `[${node.inputs.join(", ")}] -> ${result}`;
                    
                    // ================================================================
                    // Debounce: Suppress consecutive same outputs within 500ms
                    // But always output if value is different or debounce time expired
                    // ================================================================
                    const now = Date.now();
                    const timeSinceLastOutput = now - lastOutputTime;
                    const isSameOutput = result === lastOutputValue;
                    const shouldSuppress = node.debounceMs > 0 && isSameOutput && timeSinceLastOutput < node.debounceMs;
                    
                    if (shouldSuppress) {
                        // Same output within debounce window - don't send, just update status
                        utils.setStatusUnchanged(node, `${statusText} (debouncing)`);
                    } else {
                        // Different output or debounce period expired - send it
                        if (isUnchanged) {
                            utils.setStatusUnchanged(node, statusText);
                        } else {
                            utils.setStatusChanged(node, statusText);
                        }
                        
                        // Record output for next debounce comparison
                        lastOutputTime = now;
                        lastOutputValue = result;
                        
                        // Send output to allow all downstream branches to update
                        const output = {};
                        RED.util.setMessageProperty(output, node.outputProperty, result, true);
                        send(output);
                    }
                    
            lastResult = result;
            lastInputs = node.inputs.slice();
            if (done) done();
        });

        node.on("close", function(done) {
            done();
        });
    }

    RED.nodes.registerType("or-block", OrBlockNode);
};