// Imported only by the isolated idle ConPTY benchmark. Count frame requests,
// actual composition and terminal submissions independently of visible changes.
import { writeFileSync } from "node:fs";
import { ProcessTerminal, TuiAltScreen } from "@super-pi/tui";

const origin = BigInt(process.env.SP_BENCH_START_NS);
const from = Number(process.env.SP_BENCH_FROM_MS);
const to = Number(process.env.SP_BENCH_TO_MS);
const counts = { requests: 0, statuslineRequests: 0, renders: 0, writes: 0, active: false };
function wrap(type, method, key) {
	const original = type.prototype[method];
	if (typeof original !== "function") throw new Error("missing " + method);
	type.prototype[method] = function (...args) {
		const time = Number(process.hrtime.bigint() - origin) / 1e6;
		if (time >= from && time < to) {
			counts[key]++;
			if (key === "requests" && new Error().stack?.includes("statusline.js")) counts.statuslineRequests++;
		}
		if (time < from && key === "writes") counts.active = true;
		return original.apply(this, args);
	};
}
wrap(TuiAltScreen, "requestRender", "requests");
wrap(TuiAltScreen, "doRender", "renders");
wrap(ProcessTerminal, "writeFrame", "writes");
process.once("exit", () => writeFileSync("idle-counts.json", JSON.stringify(counts)));
