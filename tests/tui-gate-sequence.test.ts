import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const captureUrl = new URL("./helpers/headless-capture-terminal.ts", import.meta.url).href;
const benchmark = fileURLToPath(new URL("../scripts/bench/tui-real-leaf-allocations.ts", import.meta.url));

function runSequence(injection = "") {
	const preload = `import { HeadlessCaptureTerminal } from ${JSON.stringify(captureUrl)};
		const terminal = HeadlessCaptureTerminal.prototype;
		const write = terminal.write;
		const writeFrame = terminal.writeFrame;
		${injection}`;
	const result = spawnSync(process.execPath, [
		"--expose-gc", "--experimental-strip-types", "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
		benchmark, "--assistant-fixture", "alternating-tail", "--assistant-transform", "streaming",
		"--updates", "500", "--warmup", "50", "--structural-updates", "1000", "--instrument-components", "--verify-output",
	], { encoding: "utf8", timeout: 30_000 });
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	return result;
}

test("TUI gate rejects corrupt intermediate frames even when frame 550 restores the screen", () => {
	const result = runSequence(`terminal.write = function (data) {
		if (this.framesReceived >= 51 && this.framesReceived <= 549) data = data.replace(/尾部-\\d/, "X");
		return write.call(this, data);
	};`);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /measured frame 1 \(terminal frame 51\): visible output/);
});

test("TUI gate checks warmup output, not just measured output", () => {
	const result = runSequence(`terminal.write = function (data) {
		if (this.framesReceived === 50) data = data.replace(/尾部-\\d/, "尾部-2");
		return write.call(this, data);
	};`);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /warmup frame 50 \(terminal frame 50\): visible output/);
});

test("TUI gate rejects a stale tail block late in measurement", () => {
	const result = runSequence(`terminal.write = function (data) {
		if (this.framesReceived === 549) data = data.replace(/尾部-\\d/, "尾部-1");
		return write.call(this, data);
	};`);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /measured frame 499 \(terminal frame 549\): visible output/);
});

test("TUI gate rejects a missing frame at the update it belongs to", () => {
	const result = runSequence(`let dropped = false;
	terminal.writeFrame = function (data, generation) {
		if (!dropped && this.framesReceived === 50) {
			dropped = true;
			this.frameWriteCompletion?.(generation);
			return;
		}
		return writeFrame.call(this, data, generation);
	};`);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /measured frame 1 \(terminal frame 51\): frame count/);
});

test("TUI gate checks the visible viewport, not rows in scrollback", () => {
	const result = runSequence(`terminal.write = function (data) {
		// Draw the same frames on the normal buffer, where a scroll can preserve old rows in history.
		if (this.framesReceived === 1) data = "\\x1b[?1049l" + data;
		if (this.framesReceived === 550) data += "\\x1b[40;1H\\n";
		return write.call(this, data);
	};`);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /measured frame 500 \(terminal frame 550\): visible output/);
});

test("TUI gate accepts all 50 warmup and 500 measured frames in order", () => {
	const result = runSequence();
	assert.equal(result.status, 0, result.stderr);
	const fixture = JSON.parse(result.stdout).fixtures[0].results[0];
	assert.equal(fixture.framesReceived, 550);
	assert.equal(fixture.framesVerified, 550);
});
