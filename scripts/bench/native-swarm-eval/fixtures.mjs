import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const local = name => readFileSync(new URL(name, import.meta.url), "utf8").replaceAll("\r\n", "\n");
function replaceOnce(source, before, after) {
	assert.ok(source.includes(before) && source.indexOf(before) === source.lastIndexOf(before), "unexpected fixture interface");
	return source.replace(before, after);
}

// Materialize after export, in the scorer only. The same probes run on either input.
// The pinned tests supply offline providers, CLIs, delivery, and native search instrumentation.
export function prepare(repo, task, cwd, candidateInstall) {
	const hash = createHash("sha256");
	const archived = file => repo.read(task.fix, file).toString("utf8");
	const suites = [];
	function install(path, source) {
		if (candidateInstall) return candidateInstall(path, source);
		hash.update(path).update("\0").update(source).update("\0");
		writeFileSync(join(cwd, path), source, { flag: "wx" });
	}
	function suite(name, patterns, extra = "") {
		const path = "tests/oracle-" + name + ".test.ts";
		let source = archived("tests/" + name + ".test.ts");
		if (name === "grep-context-allocation") {
			source = replaceOnce(source, "../scripts/bench/grep-context.ts", "../scripts/bench/oracle-grep.ts");
			// The benchmark starts its own Node process. It must use this copy's sources too.
			source = replaceOnce(source, '["--expose-gc",', '["--import", "./grade-source.mjs", "--expose-gc",');
		}
		install(path, source + "\n" + extra);
		suites.push({ path, patterns });
	}
	hash.update(local("fixtures.mjs")).update(local("grade.mjs")).update(local("trees.mjs"));
	if (!candidateInstall) install("grade-source.mjs", local("source.mjs"));
	switch (task.id) {
		case "S1":
			install("tests/probe.mjs", local("transcript.mjs"));
			suite("codemode-tree", ["background reports and automatic", "shell admissions disappear"]);
			suite("custom-message-ordering", ["task reports join"]);
			suite("subagent-parent-execution", ["first request exposes delegation"]);
			suite("subagent-management", ["foreground handoff retains", "background returns IDs"]);
			suite("background-shell-tasks", ["background footer summarizes", "real reload restores", "bash authorized background",
				"terminal background evidence", "old task completion", "background nonzero completion"]);
			break;
		case "S2":
			install("tests/probe.mjs", local("suffix.mjs"));
			suite("compaction-request-epoch", ["Responses suffix stops", "checkpoint accepts only", "JSON-copying context"]);
			break;
		case "S3": {
			const bench = archived("scripts/bench/tui-tool-leaf-allocations.ts");
			// H1 has no opt-in API. Leave the original custom callback untouched on that side.
			let adapted = replaceOnce(bench, "import { borrowResultInputs } from", "import * as lifecycle from");
			if (candidateInstall) {
				adapted = 'import { optIn } from "./opt-in.mjs";\nlet enabled = false;\n' + adapted;
				adapted = replaceOnce(adapted, "if (borrowCustom) borrowResultInputs(definition.renderResult!);",
					"if (borrowCustom) enabled = optIn(definition, lifecycle) === true;");
				adapted = replaceOnce(adapted, "benchmark: paced ?", "enabled, benchmark: paced ?");
			} else {
				adapted = replaceOnce(adapted, "if (borrowCustom) borrowResultInputs(",
					'if (borrowCustom && "borrowResultInputs" in lifecycle) lifecycle.borrowResultInputs(');
			}
			// Compact read intentionally hides the result. Expand before warmup, never after the last update.
			adapted = replaceOnce(adapted, "transcript.addRetainedChild(component,",
				"component.setExpanded(true);\n\ttranscript.addRetainedChild(component,");
			// Paced delivery already paints each flush. Drain the synchronous burst once outside profiling.
			adapted = replaceOnce(adapted, "let finalText =",
				"if (!paced) fixture.renderer.renderNow();\n\tconst painted = fixture.renderer.previousScreen.slice();\n\tlet finalText =");
			install("scripts/bench/oracle-leaf.ts", replaceOnce(adapted, "finalSentinelCorrect:", "painted, finalSentinelCorrect:"));
			if (candidateInstall) break;
			suite("tui-tool-leaf-closeout", ["sync result inputs", "built-in result updates", "oracle renderer replacement",
				"custom renderCall remains", "slow observers retain"], local("replacement.txt"));
			suite("tool-reliability-recovery", ["browser extension preserves failure"]);
			break;
		}
		case "S4":
			install("tests/probe.mjs", local("search.mjs"));
			install("scripts/bench/oracle-grep.ts", archived("scripts/bench/grep-context.ts"));
			suite("grep-display-path", ["custom context scans"]);
			suite("grep-context-allocation", ["grep context bounded storage"]);
			break;
		case "S5":
			suite("subagent-parent-execution", ["hosted child discovery succeeds", "hosted read deny rule", "mid-run executionBoundary",
				"hosted host-restricted prompts"], local("discovery.txt"));
			break;
		default: throw Error("Unknown case");
	}
	return { suites, hash: hash.digest("hex") };
}
