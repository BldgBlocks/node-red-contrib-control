const assert = require("assert");
const { helper, buildFlow, waitForMessage } = require("./test-helpers");
const pidBlock = require("../nodes/pid-block");

function pidConfig(overrides = {}) {
    return {
        inputProperty: "payload",
        kp: 2,
        kpType: "num",
        ki: 0,
        kiType: "num",
        kd: 0,
        kdType: "num",
        setpoint: 10,
        setpointType: "num",
        setpointRateLimit: 0,
        setpointRateLimitType: "num",
        deadband: 0,
        deadbandType: "num",
        dbBehavior: "ReturnToZero",
        outMin: null,
        outMinType: "num",
        outMax: null,
        outMaxType: "num",
        maxChange: 0,
        maxChangeType: "num",
        run: true,
        runType: "bool",
        directAction: false,
        ...overrides
    };
}

// Run the node once with lastTime backdated by 1 second so interval = 1
function runOnce(node, output, payload) {
    node.lastTime = Date.now() - 1000;
    const msgPromise = waitForMessage(output);
    node.receive({ payload });
    return msgPromise;
}

describe("pid-block anti-windup", function() {
    afterEach(() => helper.unload());

    it("clamps integral contribution within output limits", function(done) {
        // kp=0.5, ki=0.01 -> kpki = 0.005; outMax=100
        // maxInt = 100 * 0.005 = 0.5, divisor = 0.005
        // errorSum clamped to 0.5/0.005 = 100
        // integral contribution = 0.005 * 100 = 0.5... but output clamp also applies
        helper.load(pidBlock, buildFlow("pid-block", pidConfig({
            kp: 0.5, ki: 0.01, outMax: 100, outMin: 0
        })), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            // Large error sustained over many cycles should saturate the integrator
            // but the integral contribution (kp*ki*errorSum) must stay within [outMin, outMax]
            let chain = Promise.resolve();
            for (let i = 0; i < 50; i++) {
                chain = chain.then(() => runOnce(node, output, 1000))
                    .then(msg => {
                        const integralContribution = 0.5 * 0.01 * msg.diagnostics.errorSum;
                        assert.ok(integralContribution <= 100 + 1e-6,
                            `integral contribution ${integralContribution} exceeds outMax`);
                        assert.ok(integralContribution >= 0 - 1e-6,
                            `integral contribution ${integralContribution} below outMin`);
                    });
            }
            chain.then(() => done()).catch(done);
        });
    });

    it("does not clobber a legitimate 0 outMin", function(done) {
        // outMin = 0 must be respected (not treated as null/-Infinity)
        helper.load(pidBlock, buildFlow("pid-block", pidConfig({
            kp: 1, ki: 0.5, outMin: 0, outMax: 10
        })), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            // Drive error strongly negative (payload above setpoint with directAction off
            // gives error = setpoint - payload = negative)
            runOnce(node, output, 100).then(msg => {
                // Output should be clamped at outMin = 0, not below
                assert.ok(msg.payload >= 0 - 1e-6, `output ${msg.payload} below outMin 0`);
                done();
            }).catch(done);
        });
    });

    it("handles kp=0 with ki!=0 without division by zero", function(done) {
        // kp=0, ki=0.5: product = 0, divisor falls back to 1.
        // minInt/maxInt are 0 when kpkiConst is 0, so errorSum is pinned to 0.
        helper.load(pidBlock, buildFlow("pid-block", pidConfig({
            kp: 0, ki: 0.5, outMax: 100
        })), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            // The input handler is async (property evaluation), so wait a tick
            // before asserting on node state.
            runOnce(node, output, 5).then(() => setTimeout(() => {
                // Integral contributes nothing when kp=0 (intGain = kp*ki*errorSum)
                assert.strictEqual(node.errorSum, 0);
                done();
            }, 50)).catch(done);
        });
    });

    it("reset context zeroes the integrator", function(done) {
        helper.load(pidBlock, buildFlow("pid-block", pidConfig({ ki: 1 })), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            // Accumulate some integral (wait for async handler to finish)
            runOnce(node, output, 5).then(() => setTimeout(() => {
                assert.notStrictEqual(node.errorSum, 0);
                // Reset (also async — wait for it to process)
                node.receive({ context: "reset", payload: true });
                setTimeout(() => {
                    assert.strictEqual(node.errorSum, 0);
                    done();
                }, 50);
            }, 50)).catch(done);
        });
    });
});