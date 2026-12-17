import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { rgPath } from "@vscode/ripgrep";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { NodeExecutionEnv } from "../packages/agent/src/harness/env/nodejs.ts";
import { resolveReadToolPath } from "../packages/agent/src/harness/tools/path-utils.ts";
import { createReadToolDefinition } from "../packages/coding-agent/src/core/tools/read.ts";
import { createLsToolDefinition } from "../packages/coding-agent/src/core/tools/ls.ts";
import { createFindToolDefinition } from "../packages/coding-agent/src/core/tools/find.ts";
import { createGrepToolDefinition } from "../packages/coding-agent/src/core/tools/grep.ts";
import { createAstSearchToolDefinition } from "../packages/coding-agent/src/core/tools/ast-search.ts";
import { resolveReadPath, resolveReadPathAsync, resolveToCwd } from "../packages/coding-agent/src/core/tools/path-utils.ts";
import { attachToolPath } from "../packages/coding-agent/src/core/files/tool-path-authorization.ts";

function fixture(t: TestContext) {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sp-spellings-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}
function grepFixture(t: TestContext) {
	const root = fixture(t);
	// Keep real rg execution independent of the machine's PATH and managed binaries.
	const previous = { PATH: process.env.PATH, SP_CODING_AGENT_DIR: process.env.SP_CODING_AGENT_DIR };
	process.env.SP_CODING_AGENT_DIR = root;
	process.env.PATH = dirname(rgPath) + delimiter + (previous.PATH ?? "");
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	return root;
}
const literal = "@a\u3000b";
const plain = "@a b";
const absent = () => Object.assign(new Error("absent"), { code: "ENOENT" });
const ctx = {} as never;

test("CLI, local backend and harness prefer the literal name, including decoded URLs", async t => {
	const root = fixture(t);
	const env = new NodeExecutionEnv({ cwd: root });
	for (const [requested, existing] of [[literal, plain], ["100% #1\u00a0note", "100% #1 note"],
		["capture 1 PM.png", "capture 1\u202fPM.png"], ["Capture d'écran", "Capture d’e\u0301cran"]]) {
		writeFileSync(join(root, existing), "compatible");
		for (const name of [existing, requested]) {
			if (name === requested) writeFileSync(join(root, requested), "literal");
			for (const path of [requested, pathToFileURL(join(root, requested)).href]) {
				const expected = join(root, name);
				assert.equal(resolveReadPath(path, root), expected);
				assert.equal(await resolveReadPathAsync(path, root), expected);
				assert.equal(await resolveReadToolPath(env, path), expected);
				const result = await createReadToolDefinition(root).execute("read", { path }, undefined, undefined, ctx);
				assert.equal((result.content[0] as any).text, name === requested ? "literal" : "compatible");
			}
		}
	}
});

test("lookup never changes implicit cwd or bypasses a dangling link", async t => {
	const root = fixture(t), cwd = join(root, literal), other = join(root, plain);
	mkdirSync(cwd); mkdirSync(other);
	writeFileSync(join(other, plain), "wrong");
	assert.equal(await resolveReadPathAsync(literal, cwd), join(cwd, literal));
	writeFileSync(join(cwd, plain), "alternate");
	symlinkSync(join(cwd, "absent"), join(cwd, literal), process.platform === "win32" ? "junction" : "dir");
	assert.equal(await resolveReadPathAsync(literal, cwd), join(cwd, literal));
	await assert.rejects(createReadToolDefinition(cwd).execute("read", { path: literal }, undefined, undefined, ctx));
});

test("real listing, grep and AST search prefer a literal directory and fall back only when absent", async t => {
	const root = grepFixture(t);
	for (const dir of [plain, literal]) {
		mkdirSync(join(root, dir));
		const value = dir === plain ? "compatible" : "literal";
		writeFileSync(join(root, dir, value + ".ts"), "db.get('" + value + "');");
		writeFileSync(join(root, dir, "same.ts"), "db.get('" + value + "');");
		const ls = await createLsToolDefinition(root).execute("ls", { path: literal }, undefined, undefined, ctx);
		assert.equal((ls.content[0] as any).text, value + ".ts\nsame.ts");
		const path = join(literal, "same.ts");
		const grep = await createGrepToolDefinition(root).execute("grep", { path, pattern: "db" }, undefined, undefined, ctx);
		assert.ok((grep.content[0] as any).text.includes(value));
		const ast = await createAstSearchToolDefinition(root).execute("ast_search", { path, pattern: "db.get($KEY)" }, undefined, undefined, ctx);
		assert.ok((ast.content[0] as any).text.includes(join(root, dir, "same.ts")), (ast.content[0] as any).text);
	}
});

test("custom access probes only its own backend, once per candidate, preserving this", async t => {
	const root = fixture(t);
	writeFileSync(join(root, literal), "local");
	writeFileSync(join(root, plain), "local");
	for (const selected of [literal, plain]) {
		const probes: string[] = [];
		const operations = {
			async access(path: string) {
				assert.equal(this, operations);
				probes.push(path);
				if (path !== join(root, selected)) throw absent();
			},
			async readFile(path: string) { assert.equal(path, join(root, selected)); return Buffer.from("remote"); },
		};
		const read = await createReadToolDefinition(root, { operations }).execute("read", { path: literal }, undefined, undefined, ctx);
		assert.equal((read.content[0] as any).text, "remote");
		assert.deepEqual(probes, selected === literal ? [join(root, literal)] : [join(root, literal), join(root, plain)]);
	}
});

for (const kind of ["ls", "find"] as const) test(kind + " custom exists false means absent, a bound grant never switches", async t => {
	const root = fixture(t), probes: string[] = [];
	const operations = {
		exists(path: string) { assert.equal(this, operations); probes.push(path); return path === join(root, plain); },
		stat(path: string) { return { isDirectory: () => path === join(root, plain) }; },
		readdir(path: string) { assert.equal(path, join(root, plain)); return ["item"]; },
		glob(_pattern: string, path: string) { return this.readdir(path); },
	};
	const tool = kind === "find" ? createFindToolDefinition(root, { operations }) : createLsToolDefinition(root, { operations });
	const input = { path: literal, pattern: "*" };
	const signal = new AbortController().signal;
	const result = await tool.execute(kind, input, signal, undefined, ctx);
	assert.equal((result.content[0] as any).text, "item");
	assert.deepEqual(probes, [join(root, literal), join(root, plain)]);
	probes.length = 0;
	attachToolPath(input, kind, kind, join(root, literal), () => {});
	await assert.rejects(tool.execute(kind, input, signal, undefined, ctx), /not found/);
	assert.deepEqual(probes, [join(root, literal)]);
	assert.equal(getEventListeners(signal, "abort").length, 0);
});

for (const code of ["EACCES", "ENOTDIR", "offline", "abort"]) test("custom access stops after " + code, async t => {
	const root = fixture(t), probes: string[] = [], controller = new AbortController();
	const error = Object.assign(new Error(code), { code });
	const tool = createReadToolDefinition(root, { operations: {
		async access(path) {
			probes.push(path);
			if (code === "abort") { controller.abort(); throw absent(); }
			throw error;
		},
		async readFile() { throw Error("unexpected read"); },
	} });
	await assert.rejects(tool.execute("read", { path: literal }, controller.signal, undefined, ctx),
		code === "abort" ? /aborted/i : error);
	assert.deepEqual(probes, [join(root, literal)]);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("custom grep treats false as a file and never repeats the selected probe", async t => {
	const root = grepFixture(t), probes: string[] = [];
	writeFileSync(join(root, literal), "correct");
	writeFileSync(join(root, plain), "wrong");
	const tool = createGrepToolDefinition(root, { operations: {
		isDirectory(path) { probes.push(path); return false; },
		readFile() { throw Error("unexpected context"); },
	} });
	const result = await tool.execute("grep", { path: literal, pattern: "correct" }, undefined, undefined, ctx);
	assert.match((result.content[0] as any).text, /correct/);
	assert.deepEqual(probes, [join(root, literal)]);
});

test("local probes stop on denial and abort, and skip lstat for a single spelling", async t => {
	const root = fixture(t);
	writeFileSync(join(root, plain), "alternate");
	for (const code of ["EACCES", "ENOTDIR", "abort"]) {
		const controller = new AbortController();
		const probe = t.mock.method(fs, "lstat", async () => {
			if (code === "abort") { controller.abort(); throw absent(); }
			throw Object.assign(new Error(code), { code });
		});
		syncBuiltinESMExports();
		try {
			assert.equal(await resolveReadPathAsync(plain, root), join(root, plain));
			assert.equal(probe.mock.callCount(), 0);
			await assert.rejects(resolveReadPathAsync(literal, root, controller.signal), code === "abort" ? /aborted/i : { code });
			assert.equal(probe.mock.callCount(), 1);
		} finally {
			probe.mock.restore();
			syncBuiltinESMExports();
		}
	}
});

test("custom read deduplicates absolute candidates and preserves the original absence", async t => {
	const root = fixture(t), probes: string[] = [];
	const start = absent();
	const tool = createReadToolDefinition(root, { operations: {
		async access(path) {
			probes.push(path);
			throw probes.length === 1 ? start : absent();
		},
		async readFile() { throw Error("unexpected read"); },
	} });
	await assert.rejects(tool.execute("read", { path: "a'/../" + literal }, undefined, undefined, ctx), error => error === start);
	assert.deepEqual(probes, [join(root, literal), join(root, plain)]);
});

test("a custom read never probes another candidate once permission is bound", async t => {
	const root = fixture(t), input = { path: literal }, probes: string[] = [];
	const tool = createReadToolDefinition(root, { operations: {
		async access(path) { probes.push(path); throw absent(); },
		async readFile() { throw Error("unexpected read"); },
	} });
	attachToolPath(input, "read", "read", join(root, plain), () => {});
	await assert.rejects(tool.execute("read", input, undefined, undefined, ctx), /absent/);
	assert.deepEqual(probes, [join(root, plain)]);
});

test("file URLs decode exactly once before spelling lookup, preserving separators and percent signs", async t => {
	const root = fixture(t);
	const pairs = [["Q%20A", "Q A"], ["Q#A", "Q/A"], ["100%", "100"]];
	if (process.platform !== "win32") pairs.push(["Q\\A", "Q/A"], ["Q\tA", "QA"]);
	for (const [given, wrong] of pairs) {
		const requested = join(root, given + "\u3000B.md");
		const compatible = join(root, given + " B.md");
		const sibling = join(root, wrong + "\u3000B.md");
		mkdirSync(dirname(sibling), { recursive: true });
		writeFileSync(sibling, "wrong");
		writeFileSync(compatible, "compatible");
		const url = pathToFileURL(requested).href;
		for (const expected of [compatible, requested]) {
			if (expected === requested) writeFileSync(requested, "exact");
			assert.equal(await resolveReadPathAsync(url, root), expected);
			assert.equal(resolveReadPath(url, root), expected);
			const result = await createReadToolDefinition(root).execute("read", { path: url }, undefined, undefined, ctx);
			assert.equal((result.content[0] as any).text, expected === requested ? "exact" : "compatible");
		}
	}
});

test("a single successful remote lookup followed by cancellation stops read, ls, find and grep", async t => {
	const root = grepFixture(t);
	for (const kind of ["read", "ls", "find", "grep"]) {
		const controller = new AbortController();
		const calls: string[] = [];
		function probe(path: string) {
			calls.push(path);
			controller.abort();
			return true;
		}
		function unexpected(): never {
			calls.push("continued");
			throw new Error("unexpected follow-up");
		}
		const operations = { exists: probe, isDirectory: probe, async access(path: string) { probe(path); },
			stat: unexpected, readdir: unexpected, glob: unexpected, readFile: unexpected };
		const tool = kind === "read" ? createReadToolDefinition(root, { operations }) :
			kind === "ls" ? createLsToolDefinition(root, { operations }) :
			kind === "find" ? createFindToolDefinition(root, { operations }) : createGrepToolDefinition(root, { operations });
		await assert.rejects(tool.execute(kind, { path: "single", pattern: "needle" }, controller.signal, undefined, ctx), /abort/i);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.deepEqual(calls, [join(root, "single")], kind);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	}
});

test("UNC file URLs use native host handling and never become relative paths", () => {
	const url = "file://server/share/@100%25%20%23.md";
	if (process.platform === "win32") {
		assert.equal(resolveToCwd(url, process.cwd()), "\\\\server\\share\\@100% #.md");
	} else {
		assert.throws(() => resolveToCwd(url, process.cwd()), { code: "ERR_INVALID_FILE_URL_HOST" });
	}
});
