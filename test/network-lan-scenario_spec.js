/**
 * Network LAN scenario tests — proof flow
 * examples/proofs/network-lan-scenario.json.
 *
 * The "LAN" is mocked in test code: the bridge's output wire plays the
 * outbound WebSocket requests, and the test replies on the bridge's input
 * with matching requestId — exactly what a real remote device would do.
 *
 * Flow:
 *   network-point-read (#101) --event--> bridge --wire--> [test mock device]
 *   network-point-write (#202 @8) --event--> bridge --wire--> [test mock device]
 *
 * The mock device answers reads with a value, writes with a confirmation,
 * and can be told to stay silent (timeout path) or reply with an error.
 */
const assert = require("assert");
const { helper, wait } = require("./test-helpers");
const { loadProofFlow, shimFlow } = require("./proof-loader");
const bridgeNode = require("../nodes/network-service-bridge");
const readNode = require("../nodes/network-point-read");
const writeNode = require("../nodes/network-point-write");
const registryNode = require("../nodes/network-service-registry");

describe("network LAN scenarios (mocked remote device)", function() {
    this.timeout(10000);

    const keepTypes = [
        "network-service-bridge",
        "network-point-read",
        "network-point-write",
        "network-service-registry"
    ];
    const registers = [bridgeNode, readNode, writeNode, registryNode];

    /**
     * Load the proof flow and return handles plus a mock-device controller.
     * The mock listens on the bridge output wire; call mock.reply(...) to
     * answer the latest request, or mock.silent = true to drop it.
     */
    async function setup() {
        const flow = shimFlow(loadProofFlow("network-lan-scenario.json"), keepTypes);

        await new Promise((resolve, reject) => {
            helper.load(registers, flow, function(err) {
                if (err) return reject(err);
                resolve();
            });
        });

        const bridge = helper.getNode("lan-bridge");
        const reader = helper.getNode("lan-reader");
        const writer = helper.getNode("lan-writer");
        const readWatch = helper.getNode("lan-read-watch");
        const writeWatch = helper.getNode("lan-write-watch");

        // Mock device: capture every outbound request on the wire.
        const mock = {
            requests: [],
            silent: false,
            /** Reply to the most recent request with a read value. */
            replyRead(pointId, value) {
                const req = this.requests[this.requests.length - 1];
                bridge.receive({
                    action: "read",
                    requestId: req.requestId,
                    value,
                    network: { pointId },
                    status: { code: "ok" }
                });
            },
            /** Reply to the most recent request with a write confirmation. */
            replyWrite(pointId) {
                const req = this.requests[this.requests.length - 1];
                bridge.receive({
                    action: "write",
                    requestId: req.requestId,
                    pointId,
                    status: { code: "ok" }
                });
            },
            /** Reply to the most recent request with an error. */
            replyError(pointId, message) {
                const req = this.requests[this.requests.length - 1];
                bridge.receive({
                    action: req.action,
                    requestId: req.requestId,
                    pointId,
                    status: { code: "error", message }
                });
            }
        };
        helper.getNode("lan-wire-out").on("input", msg => {
            mock.requests.push(msg);
            if (!mock.silent) {
                // Default behavior: nothing automatic — tests decide.
            }
        });

        return { bridge, reader, writer, readWatch, writeWatch, mock };
    }

    afterEach(function(done) {
        helper.unload().then(() => done()).catch(done);
    });

    it("read round trip: point-read emits the remote value on its output", async function() {
        const { reader, readWatch, mock } = await setup();

        const outputs = [];
        readWatch.on("input", msg => outputs.push(msg));

        reader.receive({ action: "poll" });
        await wait(20);

        assert.strictEqual(mock.requests.length, 1, "bridge forwarded one read request");
        assert.strictEqual(mock.requests[0].action, "read");
        assert.strictEqual(mock.requests[0].pointId, 101);

        mock.replyRead(101, 72.5);
        await wait(20);

        assert.strictEqual(outputs.length, 1, "reader emitted the value");
        assert.strictEqual(outputs[0].payload, 72.5);
        assert.strictEqual(outputs[0].pointId, 101);
        assert.strictEqual(outputs[0].action, "pointUpdate");
    });

    it("read cache: getPoint serves the cached value without a new request", async function() {
        const { reader, mock } = await setup();

        reader.receive({ action: "poll" });
        await wait(20);
        mock.replyRead(101, 68);
        await wait(20);

        const requestsBefore = mock.requests.length;
        let served = null;
        // Capture the getPoint response by listening on the reader's wire
        const readWatch = helper.getNode("lan-read-watch");
        readWatch.on("input", msg => { if (msg.action === "getPointResponse") served = msg; });
        reader.receive({ action: "getPoint" });
        await wait(20);

        assert.strictEqual(mock.requests.length, requestsBefore, "no new wire request for cached serve");
        assert.ok(served, "getPointResponse emitted");
        assert.strictEqual(served.value, 68);
        assert.strictEqual(served.cached, true);
    });

    it("write round trip: point-write confirms with priority and value", async function() {
        const { writer, writeWatch, mock } = await setup();

        const outputs = [];
        writeWatch.on("input", msg => outputs.push(msg));

        writer.receive({ payload: 42 });
        await wait(20);

        assert.strictEqual(mock.requests.length, 1, "bridge forwarded one write request");
        assert.strictEqual(mock.requests[0].action, "write");
        assert.strictEqual(mock.requests[0].pointId, 202);
        assert.strictEqual(mock.requests[0].priority, 8);
        assert.strictEqual(mock.requests[0].value, 42);

        mock.replyWrite(202);
        await wait(20);

        assert.strictEqual(outputs.length, 1, "writer emitted confirmation");
        assert.strictEqual(outputs[0].action, "writeConfirmed");
        assert.strictEqual(outputs[0].payload, 42);
        assert.strictEqual(outputs[0].priority, 8);
    });

    it("remote error on read keeps the reader in waiting state", async function() {
        const { reader, readWatch, mock } = await setup();

        const outputs = [];
        readWatch.on("input", msg => outputs.push(msg));

        reader.receive({ action: "poll" });
        await wait(20);
        mock.replyError(101, "point not found");
        await wait(20);

        assert.strictEqual(outputs.length, 0, "no output on error");
        assert.strictEqual(reader.cache.value, null, "cache untouched on error");
    });

    it("bridge tracks the pending request until the remote replies", async function() {
        const { bridge, reader, mock } = await setup();

        reader.receive({ action: "poll" });
        await wait(20);
        assert.strictEqual(mock.requests.length, 1);

        assert.ok(reader.isPollPending, "reader tracks pending read");
        const requestId = mock.requests[0].requestId;
        assert.ok(bridge.pendingRequests[requestId], "bridge tracks pending request");

        // Answer it so unload doesn't flush a stale pending request.
        mock.replyRead(101, 1);
        await wait(20);
        assert.strictEqual(reader.isPollPending, false, "pending cleared after reply");
        assert.strictEqual(bridge.pendingRequests[requestId], undefined, "bridge pending cleared");
    });

    it("stale requestId is ignored by the bridge", async function() {
        const { bridge, reader, readWatch, mock } = await setup();

        const outputs = [];
        readWatch.on("input", msg => outputs.push(msg));

        reader.receive({ action: "poll" });
        await wait(20);
        const realRequestId = mock.requests[0].requestId;

        // Reply with a bogus requestId — bridge must drop it.
        bridge.receive({
            action: "read",
            requestId: "bogus-id",
            value: 99,
            network: { pointId: 101 },
            status: { code: "ok" }
        });
        await wait(20);
        assert.strictEqual(outputs.length, 0, "stale response ignored");
        assert.ok(reader.isPollPending, "reader still pending");

        // The real reply still works.
        mock.replyRead(101, 55);
        await wait(20);
        assert.strictEqual(outputs.length, 1);
        assert.strictEqual(outputs[0].payload, 55);
        assert.notStrictEqual(realRequestId, "bogus-id");
    });
});