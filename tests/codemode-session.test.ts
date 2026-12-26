import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, toNamespacedPath } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createJiti } from "jiti";
import { Type } from "typebox";
import { releaseComponentRenderCaches } from "@super-pi/tui";
import { stripVTControlCharacters } from "node:util";
import { CodemodeTreeComponent } from "../packages/coding-agent/src/modes/interactive/components/codemode-tree.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { createAgentSession, type CreateAgentSessionOptions } from "../packages/coding-agent/src/core/sdk.ts";
import { DefaultResourceLoader } from "../packages/coding-agent/src/core/resource-loader.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { FileChangesV3 } from "../packages/coding-agent/src/core/files/file-changes-v3.ts";
import { isMutationEffectCommit } from "./helpers/file-mutation-progress.ts";
import { AssistantMessageEventStream } from "../packages/ai/src/utils/event-stream.ts";
import type { AssistantMessage, Context } from "../packages/ai/src/types.ts";
import type { InlineExtension, ExtensionFactory, ToolCatalogSnapshot } from "../packages/coding-agent/src/core/extensions/types.ts";
import { CODEMODE_DESCRIPTION, CODEMODE_STORE_ENTRY, CODEMODE_CALL_ENTRY } from "../packages/coding-agent/src/core/codemode-constants.ts";
import { CodemodeStore } from "../packages/coding-agent/src/core/codemode-store.ts";
import { CodemodeController } from "../packages/coding-agent/src/core/codemode.ts";
import { browserResultText, formatFailure } from "../packages/extensions/browser-use/index.ts";
import { privateOutputFileSystem } from "../packages/coding-agent/src/utils/private-output-file.ts";
import { getShellCwdBinding } from "../packages/coding-agent/src/core/tools/shell-cwd.ts";
import { createMcpTypedSource } from "../packages/coding-agent/src/core/tool-result-source.ts";
import { CODEMODE_RESULT_ENTRY } from "../packages/coding-agent/src/core/codemode-constants.ts";
import { convertResponsesTools } from "../packages/ai/src/api/openai-responses-shared.ts";
import { streamSimple as streamAnthropic } from "../packages/ai/src/api/anthropic-messages.ts";
import { streamSimple as streamChat } from "../packages/ai/src/api/openai-completions.ts";
import { streamSimple as streamResponses } from "../packages/ai/src/api/openai-responses.ts";
import { streamSimple as streamAzure } from "../packages/ai/src/api/azure-openai-responses.ts";
import { streamSimple as streamCodex } from "../packages/ai/src/api/openai-codex-responses.ts";
import { streamSimple as streamGoogle } from "../packages/ai/src/api/google-generative-ai.ts";
import { streamSimple as streamVertex } from "../packages/ai/src/api/google-vertex.ts";
import { streamSimple as streamMistral } from "../packages/ai/src/api/mistral-conversations.ts";
import { streamSimple as streamBedrock } from "../packages/ai/src/api/bedrock-converse-stream.ts";
import { streamSimple as streamPi } from "../packages/ai/src/api/pi-messages.ts";
import { conservativeModelCapabilities } from "../packages/ai/src/model-capabilities.ts";
import { fixtureWav } from "./helpers/media-wav.ts";
import { jsonMessages } from "../packages/coding-agent/src/modes/json-event.ts";
import { timedVideo } from "./helpers/media-video.ts";
import { getModel } from "@super-pi/ai/compat";
import { buildOpenAICodexRequestBody } from "../packages/ai/src/api/openai-codex-responses.ts";
import { assertResponsesAudio } from "../packages/ai/src/responses-audio.ts";
import type { Api, Model, SimpleStreamOptions, StreamFunction } from "../packages/ai/src/types.ts";
import { CODEMODE_PARAMETERS, CODEMODE_SAMPLING } from "../packages/coding-agent/src/core/codemode-constants.ts";
// @ts-expect-error JavaScript bridge
import { McpBridgeRuntime } from "../packages/mcp-bridge/src/bridge.js";

const jiti = createJiti(import.meta.url);
const { default: mutation } = await jiti.import<{ default: InlineExtension }>("../packages/extensions/mutation-guard-write/index.ts");
const { default: guardrails } = await jiti.import<{ default: InlineExtension }>("../packages/extensions/tool-loop-guardrails/index.ts");
const { collectChanges } = await jiti.import<typeof import("../packages/extensions/mutation-guard-write/changes.ts")>("../packages/extensions/mutation-guard-write/changes.ts");
async function currentFileChanges(manager: SessionManager, cwd: string) {
  const records = collectChanges(manager.getBranch(), cwd), owner = new FileChangesV3(manager);
  try {
    for (const call of await owner.calls()) {
      owner.open(call.ref); let more: boolean;
      do { const page = owner.nextItems(); for (const row of page.records) records.push(row); more = page.hasMore; } while (more);
    }
    return records;
  } finally { owner.dispose(); }
}
const bundledExtensionCount: number = JSON.parse(readFileSync(resolve("packages/extensions/package.json"), "utf8")).pi.extensions.length;
const { default: planMode } = await jiti.import<{ default: ExtensionFactory }>("../packages/plan-mode/src/index.ts");
const { default: toolClassification } = await jiti.import<{ default: InlineExtension }>("../packages/tool-classification/src/index.ts");
const MODEL = { id: "fixture", name: "fixture", api: "openai-responses", provider: "fixture", baseUrl: "https://example.test", reasoning: false,
	input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 } as const;
const USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

async function fixture(t: TestContext, options: Pick<CreateAgentSessionOptions, "model" | "tools" | "noTools" | "excludeTools" | "toolSelection" | "settingsManager" | "toolResultPresentation" | "extensionRunnerOptions"> = {}, factories: InlineExtension[] = [], bundle = false, persist = false) {
	const root = mkdtempSync(join(tmpdir(), "sp-codemode-session-"));
	const imageDirectories = new Set<string>();
	let shutdown: (() => Promise<void>) | undefined;
	t.after(async () => { try { await shutdown?.(); } finally {
		for (const directory of imageDirectories) rmSync(directory, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	} });
	const cwd = join(root, "work"), agentDir = join(root, "agent");
	mkdirSync(cwd); mkdirSync(agentDir);
	writeFileSync(join(cwd, "file.txt"), "hello\nworld\n");
	const settings = options.settingsManager ?? SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, ...(bundle ? { packages: [resolve("packages/extensions")] } : {}) });
	const resources = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: !bundle,
		noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: factories });
	await resources.reload();
	assert.deepEqual(resources.getExtensions().errors, []);
	if (bundle) assert.equal(resources.getExtensions().extensions.length, bundledExtensionCount + factories.length);
	const manager = persist ? SessionManager.create(cwd, join(root, "sessions")) : SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: resources, settingsManager: settings, sessionManager: manager,
		model: { ...MODEL, input: ["text"] }, modelRuntime: { hasConfiguredAuth: () => true, checkAuth: async () => ({ type: "api_key" }),
			isUsingOAuth: () => false, getModel: () => undefined, getCredentialGeneration: () => 0, getAuth: async () => undefined } as never, ...options });
	shutdown = async () => {
		session.agent.abort();
		try { await session.agent.waitForIdle(); } finally {
			await resources.getExtensions().runtime.nativeFiles?.dispose();
			await resources.getExtensions().runtime.nativeTasks?.dispose();
			session.dispose();
		}
	};
	await session.bindExtensions({});
	let id = 0;
	// An array entry is one assistant response carrying several Codemode calls.
	async function run(scripts: (string | string[])[], project?: (context: Context) => void, rawCode = false, throughSession = false) {
		const wires: Context[] = [];
		let index = 0;
		session.agent.streamFunction = (_model, context) => {
			wires.push(context); project?.(context);
			const code = scripts[index++];
			const message: AssistantMessage = { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", usage: USAGE,
				content: code === undefined ? [{ type: "text", text: "done" }] : (typeof code === "string" ? [code] : code).map(source =>
					({ type: "toolCall" as const, id: `script-${++id}`, name: "codemode", arguments: (rawCode ? source : { code: source }) as never })),
				stopReason: code === undefined ? "stop" : "toolUse", timestamp: id };
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
			return stream;
		};
		// Steering uses the session's active-run lifecycle; most fixtures exercise Agent directly.
		if (throughSession) await session.prompt("run offline fixture");
		else await session.agent.prompt("run offline fixture");
		const results = session.agent.state.messages.filter(m => m.role === "toolResult");
		for (const result of results) {
			const directory = (result.details as any)?.codemode?.imageFiles?.directory;
			if (directory) imageDirectories.add(directory);
		}
		return { wires, results };
	}
	return { session, cwd, agentDir, resources, settings, manager, run };
}

test("skill statistics distinguish base visibility, expansion and recorded read previews", async t => {
	const f = await fixture(t, { tools: ["read"] }, [pi => {
		pi.on("resources_discover", event => {
			const dir = join(event.cwd, "example");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "SKILL.md"), "---\nname: example\ndescription: synthetic\n---\nPrivate test body");
			return { skillPaths: [dir] };
		});
	}]);
	const stats = () => f.session.getSkillUsage(f.manager.getBranch());
	assert.deepEqual(stats(), { baseVisible: 1, discovered: 1, expandedBlocks: 0, readCalls: 0, bodyPreviews: 0 });
	const before = f.session.systemPrompt;
	await f.run([
		'await tools.read({path:"example/SKILL.md",limit:4});await tools.read({path:"file.txt"});',
		'await tools.read({path:"example/SKILL.md"});throw new Error("after successful read");',
		'await tools.read({path:"example/SKILL.md",offset:99999});',
	], undefined, false, true);
	assert.deepEqual(stats(), { baseVisible: 1, discovered: 1, expandedBlocks: 0, readCalls: 2, bodyPreviews: 1 });
	assert.equal(f.session.systemPrompt, before);
	await f.session.prompt("/skill:example");
	assert.deepEqual(stats(), { baseVisible: 1, discovered: 1, expandedBlocks: 1, readCalls: 2, bodyPreviews: 1 });
	assert.equal(f.session.getSkillUsage([]).readCalls, 0);
});

test("structured and raw source tools accept whole long source without replay", async t => {
	const f = await fixture(t, { tools: ["read"] });
	writeFileSync(join(f.cwd, "long-source.txt"), "tail reached");
	for (const raw of [false, true]) {
		const { results } = await f.run([`/*${" ".repeat(1024 * 1024)}*/await show((await tools.read({path:"long-source.txt"})).ref);`], undefined, raw);
		const result = results.at(-1)!;
		assert.equal(result.isError, false, JSON.stringify(result));
		assert.match(JSON.stringify(result.content), /tail reached/);
		assert.equal((result.details as any).codemode.calls.length, 1);
	}
});

test("pre-execution syntax failures stay visible collapsed and reuse the expanded diagnostic", async t => {
	initTheme("dark");
	const f = await fixture(t, { tools: ["read"] });
	const read = 'await tools.read({path:"file.txt"});';
	const line = `print("${"x".repeat(1000)}Markdown \`name\`${"y".repeat(1000)}")`;
	const broken = [read, ...Array<string>(231).fill(`// ${"padding ".repeat(7)}`), 'const py = String.raw`', line, '`;'].join("\r\n");
	const { results } = await f.run([broken, `${read} throw new SyntaxError("from script");`], undefined, true);
	const [result, runtime] = results;
	assert.equal(result!.isError, true);
	const details = (result!.details as any).codemode;
	assert.equal(details.scriptOk, false);
	assert.deepEqual(details.calls, []);
	assert.deepEqual(details.runtimeCalls, []);
	const diagnostic = result!.content.find(block => block.type === "text" && block.text.startsWith("[CODEMODE_SCRIPT]"));
	const excerpt = result!.content.find(block => block.type === "text" && block.text.startsWith("[Script source]"));
	assert.match((diagnostic as any).text, /SyntaxError: Script did not start \(line 234, byte column \d+\)/);
	assert.match((excerpt as any).text, /Markdown `name`/);
	assert.ok((excerpt as any).text.length < 200);
	assert.doesNotMatch(JSON.stringify(result!.content), /side effects are not rolled back/);
	assert.match(JSON.stringify(runtime!.content), /from script/);
	assert.doesNotMatch(JSON.stringify(runtime!.content), /Script did not start/);
	assert.equal((runtime!.details as any).codemode.calls.length, 1);
	const tree = new CodemodeTreeComponent();
	try {
		for (const expanded of [false, true, false, true]) {
			tree.updateParent(broken, result, false, true, expanded);
			const text = stripVTControlCharacters(tree.render(160).join("\n"));
			assert.match(text, /SyntaxError: Script did not start \(line 234,/);
			assert.equal(text.includes("[Script source]"), expanded);
		}
		assert.equal(tree.getLifecycleCounts().outputProjections, 1);
	} finally { releaseComponentRenderCaches(tree); }
	assert.equal(tree.getLifecycleCounts().resultReferences, 0);
	assert.equal(tree.getLifecycleCounts().textChars, 0);
});

test("a mismatched template delimiter after interpolation reports a compile hint before any child runs", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const prefix = 'await tools.read({path:"file.txt"});\nconst label = "test";\n';
	const template = 'text(`label=${label}' + "😀".repeat(200);
	const { results } = await f.run([prefix + template + ' END");', prefix + template + ' END`);'], undefined, true);
	const [failed, corrected] = results;
	assert.deepEqual((failed!.details as any).codemode.calls, []);
	assert.match(JSON.stringify(failed!.content), /unexpected end of string.*close with a backtick/);
	const block = failed!.content.find(b => b.type === "text" && b.text.startsWith("[Script source] "));
	assert.ok(block?.type === "text");
	const excerpt: string = JSON.parse(block.text.slice("[Script source] ".length));
	assert.match(excerpt, /label=\$\{label\}.*….* END"\);$/u);
	assert.equal(Buffer.from(excerpt, "utf8").toString("utf8"), excerpt);
	assert.ok(excerpt.length <= 162);
	assert.equal(corrected!.isError, false);
	assert.equal((corrected!.details as any).codemode.calls.length, 1);
	assert.match(JSON.stringify(corrected!.content), /label=test/);
});

test("a semicolon diagnostic immediately after a backtick explains embedded source quoting", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const read = 'await tools.read({path:"file.txt"});\n';
	const line = '类型("Box`1");';
	const { results } = await f.run([
		read + 'const source = `\n' + line + '\n`; text(source);',
		read + 'const source = `ok`; const x = 1 const y = 2;',
		read + "text('" + line + "');",
	], undefined, true);
	const [broken, unrelated, corrected] = results;
	assert.deepEqual((broken!.details as any).codemode.calls, []);
	assert.match(JSON.stringify(broken!.content), /line 3, byte column 13.*expecting ';'.*backtick immediately before/);
	assert.match(JSON.stringify(unrelated!.content), /expecting ';'/);
	assert.doesNotMatch(JSON.stringify(unrelated!.content), /backtick immediately before/);
	assert.equal(corrected!.isError, false);
	assert.equal((corrected!.details as any).codemode.calls.length, 1);
	assert.ok(corrected!.content.some(b => b.type === "text" && b.text.includes(line)));
});

test("bare shell syntax is diagnosed before trying any child tool", async t => {
	const f = await fixture(t, { tools: ["bash"] });
	const { results } = await f.run([
		'grep -n hello file.txt\ntext(result)',
		'const result = await tools.bash({command:"grep -n hello file.txt"}); text(result.content[0].text);',
	], undefined, true);
	const [failed, corrected] = results;
	assert.equal(failed!.isError, true);
	assert.deepEqual((failed!.details as any).codemode.calls, []);
	assert.match(JSON.stringify(failed!.content), /Script did not start.*shell tool's command string/);
	assert.equal(corrected!.isError, false);
	assert.equal((corrected!.details as any).codemode.calls[0].exitCode, 0);
	assert.match(JSON.stringify(corrected!.content), /1:hello/);
});

test("an ordinary JavaScript string leaves braced variable expansion to Bash", async t => {
	const f = await fixture(t, { tools: ["bash"] });
	const { results } = await f.run([
		'await tools.bash({command: `n=demo; echo "${n}_end"`});',
		'const command = [\'n=demo\', \'echo "${n}_end"\'].join("\\n"); await show((await tools.bash({command})).ref);',
	], undefined, true);
	const [failed, corrected] = results;
	assert.deepEqual((failed!.details as any).codemode.calls, []);
	assert.match(JSON.stringify(failed!.content), /n is not defined/);
	assert.equal(corrected!.isError, false);
	assert.equal((corrected!.details as any).codemode.calls.length, 1);
	assert.match(JSON.stringify(corrected!.content), /demo_end/);
});

test("a large JPEG goes from one captured shell result to image output without replay or Base64 text", async t => {
	const f = await fixture(t, { tools: ["bash"] });
	const { encodingFixture } = await import("./helpers/image-encoding-fixtures.ts");
	const { loadPhoton } = await import("../packages/coding-agent/src/utils/photon.ts");
	const photon = await loadPhoton();
	assert.ok(photon);
	const source = photon.PhotonImage.new_from_byteslice(await encodingFixture("photo", 1368, 1359));
	let jpg: Buffer;
	try { jpg = Buffer.from(source.get_bytes_jpeg(94)); } finally { source.free(); }
	assert.ok(jpg.toString("base64").length > 1024 * 1024);
	writeFileSync(join(f.cwd, "sheet.jpg"), jpg);
	writeFileSync(join(f.cwd, "producer.cjs"), 'const fs=require("node:fs");fs.appendFileSync("calls.txt","1");console.log(fs.readFileSync("sheet.jpg","base64"));');
	const first = (await f.run(['const r=await tools.bash({command:"node producer.cjs"}); image("data:image/jpeg;base64,"+(await readOutput(r.outputs[0].ref,{})).data.trim());'])).results.at(-1)!;
	const facts = (first.details as any).codemode.calls;
	assert.equal(facts.length, 1);
	assert.equal(facts[0].exitCode, 0);
	const ref = JSON.stringify(facts[0].outputRefs[0].ref);
	const paged = (await f.run(['let offset=0,s="";do{const p=await readOutput('+ref+',{offset,limit:135000});s+=p.data;if(p.complete) break;offset=p.nextOffset}while(offset!==null);image("data:image/jpeg;base64,"+s.trim())'])).results.at(-1)!;
	assert.equal((paged.details as any).codemode.calls.length, 0);
	for (const reply of [first, paged]) {
		const text = reply.content.map(b => b.type === "text" ? b.text : "").join("");
		assert.equal(reply.isError, false, text.slice(-400));
		assert.ok(text.length < 1024);
		assert.ok(!text.includes("/9j/"));
		const images = reply.content.filter(b => b.type === "image");
		assert.equal(images.length, 1);
		assert.equal(images[0].mimeType, "image/jpeg");
		assert.ok(Buffer.from(images[0].data, "base64").equals(jpg));
	}
	assert.equal(readFileSync(join(f.cwd, "calls.txt"), "utf8"), "1");
});

test("native captured JSON survives postprocessing failure and is read in the next script without replay", async t => {
	const f = await fixture(t, { tools: ["bash", "read"] });
	writeFileSync(join(f.cwd, "producer.cjs"), `const fs=require("node:fs");fs.appendFileSync("calls.txt","1");console.log(JSON.stringify({status:"completed",results:Array.from({length:344},(_,id)=>({id,status:id<4?"Failed":"Passed",text:"x".repeat(240)}))}));`);
	const first = await f.run(['await tools.bash({command:"node producer.cjs"}); text(unboundResult);']);
	const failed = first.results.at(-1)!;
	assert.equal(failed.isError, true);
	const facts = (failed.details as any).codemode.calls;
	assert.equal(facts.length, 1); assert.equal(facts[0].isError, false); assert.equal(facts[0].exitCode, 0); assert.equal(facts[0].resultComplete, true);
	const ref = facts[0].outputRefs[0].ref;
	const diagnostic = JSON.stringify(failed.content);
	assert.match(diagnostic, /unboundResult is not defined.*bind the awaited call/);
	assert.match(diagnostic, /use readOutput on a listed Data reference/);
	assert.match(diagnostic, /Do not rerun completed tools to recover output/);
	assert.match(diagnostic, /bash: exited; exit=0; output truncated/);
	const recoveryScript = `const page=await readOutput(${JSON.stringify(ref)},{format:"json",path:["results"],offset:340,limit:4});text({ids:page.data.map(x=>x.id),next:page.nextOffset});`;
	const recovered = (await f.run([recoveryScript])).results.at(-1)!;
	assert.equal(recovered.isError, false, JSON.stringify(recovered));
	assert.equal((recovered.details as any).codemode.calls.length, 0);
	assert.match(JSON.stringify(recovered.content), /340,341,342,343/);
	initTheme("dark");
	const tree = new CodemodeTreeComponent();
	try {
		tree.updateParent(recoveryScript, recovered, false, false, false);
		const collapsed = stripVTControlCharacters(tree.render(120).join("\n"));
		assert.match(collapsed, /Codemode \(0 child calls\) — completed/);
		assert.match(collapsed, /\{"ids":\[340,341,342,343\]/);
		assert.doesNotMatch(collapsed, /Script output|\+\d/);
	} finally { releaseComponentRenderCaches(tree); }
	assert.equal(readFileSync(join(f.cwd, "calls.txt"), "utf8"), "1");
	(f.session as any)._codemode.restoreStore();
	const expired = await f.run([`await readOutput(${JSON.stringify(ref)},{format:"json"});`]);
	assert.equal(expired.results.at(-1)?.isError, true); assert.match(JSON.stringify(expired.results.at(-1)?.content), /OUTPUT_REF_UNAVAILABLE/);
	assert.equal(readFileSync(join(f.cwd, "calls.txt"), "utf8"), "1");
});

test("the production worker receives typed MCP data separately from mixed presentation", async t => {
	let calls = 0;
	const f = await fixture(t, {}, [pi => pi.registerTool({ name: "typed_fixture", label: "typed fixture", description: "typed output", parameters: Type.Object({}),
		execute: async () => { calls++; return { content: [{ type: "text", text: "diagnostic before data" },
			{ type: "text", text: "preview", mcpSource: createMcpTypedSource("structured", { status: "complete", results: [1, 2, 3] }) }], details: {} }; } })]);
	f.session.setActiveToolsByName(["typed_fixture"]);
	const outcome = await f.run(['const r=await tools.typed_fixture({});const v=await readOutput(r.outputs[0].ref,{paths:[["results",2],["results",0],["results",1]]});text(v);']);
	assert.equal(outcome.results.at(-1)?.isError, false, JSON.stringify(outcome.results.at(-1)));
	assert.match(JSON.stringify(outcome.results.at(-1)?.content), /3,1,2/); assert.equal(calls, 1);
});

test("mixed shell and small reads expose independent script details on the first useful call", async t => {
	const f = await fixture(t, { tools: ["read", "bash"] });
	const { wires, results } = await f.run([`
		if (!("read" in tools && "bash" in tools)) throw Error("missing fixture tools");
		const b = await batch([{tool:"bash",args:{command:"printf mixed-ok"}},
			{tool:"read",args:{path:"file.txt"}}, {tool:"read",args:{path:"file.txt"}}]);
		for (const {result:r} of b.results) {
			if (r.details.shellExecution) text([r.details.shellExecution.exitCode, (await readOutput(r.outputs[0].ref)).data]);
			else text(r.content[0].text);
		}
		b.results[1].result.details.privateMarker = true;
		text(b.results[2].result.details.privateMarker === undefined ? "isolated" : "shared");
	`]);
	assert.equal(wires.length, 2);
	assert.match(wires[0]!.systemPrompt!, /Skip startup tool inventories/);
	const description = wires[0]!.tools!.find(tool => tool.name === "codemode")!.description;
	assert.match(description, /Do not spend a turn listing ALL_TOOLS/);
	assert.match(description, /omit timeout by default for foreground Bash and PowerShell/i);
	assert.doesNotMatch(description, /\btimeout:\s*\d/);
	const result = results[0]!;
	const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
	assert.equal(result.isError, false, text);
	assert.match(text, /\[0,"mixed-ok"\]/);
	assert.equal(text.match(/hello/g)?.length, 2);
	assert.match(text, /isolated/);
	assert.deepEqual((result.details as any).codemode.calls.map((item: any) => item.toolName), ["bash", "read", "read"]);
});

test("an independent missing read cannot cancel a real successful command in batch", async t => {
	const f = await fixture(t, { tools: ["read", "bash"] });
	writeFileSync(join(f.cwd, "independent.cjs"), 'require("node:fs").appendFileSync("batch-calls.txt","1");setTimeout(()=>console.log("independent command complete"),60);');
	const outcome = await f.run(['const b=await batch([{tool:"read",args:{path:"missing.txt"}},{tool:"bash",args:{command:"node independent.cjs"}}]);text(b.summary);store("batch-done",true);']);
	const result = outcome.results.at(-1)!;
	assert.equal(result.isError, false, JSON.stringify(result));
	assert.equal((result.details as any).codemode.status, "partial");
	const shell = (result.details as any).codemode.calls.find((item: any) => item.toolName === "bash");
	assert.equal(shell.isError, false); assert.equal(shell.exitCode, 0); assert.equal(shell.resultComplete, true);
	const summary = result.content.find(block => block.type === "text" && block.text.startsWith('{"completed":'));
	assert.ok(summary?.type === "text");
	const counts = JSON.parse(summary.text); assert.equal(counts.completed, 1); assert.equal(counts.failed, 1);
	assert.equal(readFileSync(join(f.cwd, "batch-calls.txt"), "utf8"), "1");
});

for (const missingReadme of [false, true]) test(`model-facing batch read example shows source in the next turn, missingReadme=${missingReadme}`, async t => {
	const f = await fixture(t, { tools: ["read"] });
	writeFileSync(join(f.cwd, "package.json"), '{"name":"fixture-batch-package"}');
	if (!missingReadme) writeFileSync(join(f.cwd, "README.md"), "fixture-batch-documentation");
	const [, example] = CODEMODE_DESCRIPTION.split("Example for reading two known files:\n");
	assert.ok(example);
	const { wires, results } = await f.run([example]);
	assert.equal(wires.length, 2);
	assert.match(wires[0]!.systemPrompt!, /Group known independent reads or checks with batch/);
	assert.equal(results.length, 1);
	assert.equal(results[0]!.isError, false);
	const followup = wires[1]!.messages.find(message => message.role === "toolResult");
	assert.ok(followup && followup.role === "toolResult");
	const text = followup.content.filter(block => block.type === "text").map(block => block.text).join("\n");
	assert.match(text, /fixture-batch-package/);
	if (missingReadme) {
		assert.match(text, /CODEMODE_PARTIAL/);
		assert.match(text, /"failed":1/);
		assert.match(text, /README\.md/);
	} else {
		assert.match(text, /fixture-batch-documentation/);
	}
});

test("shown compatible read sends its exact spelling and paired snapshot into the next CodeMode request", async t => {
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 8000 } }, [], true);
	writeFileSync(join(f.cwd, "@a b.txt"), "before\n");
	const outcome = await f.run([
		'await show((await tools.read({path:"@a\u3000b.txt"})).ref)',
		'await tools.file_batch({operations:[{operation:"edit",path:"@a b.txt",edits:[{oldText:"before",newText:"after"}]}]})',
	]);
	assert.equal(outcome.results.length, 2);
	for (const result of outcome.results) assert.equal(result.isError, false, JSON.stringify(result.content));
	const metadata = outcome.results[0]!.content.find((block: any) => block.readBoundary === "metadata");
	assert.match((metadata as any).text, /snapshot=snap_.*\n\[Read path\].*path="@a b\.txt"$/);
	assert.match(JSON.stringify(outcome.wires[1]), /\[Read path\].*@a b\.txt/);
	assert.equal(readFileSync(join(f.cwd, "@a b.txt"), "utf8"), "after\n");
});

test("the advertised file_batch example edits, overwrites and creates only its stated targets", async t => {
	const f = await fixture(t, { tools: ["read", "file_batch"] });
	writeFileSync(join(f.cwd, "guide.txt"), "status: draft\n");
	writeFileSync(join(f.cwd, "summary.txt"), "previous summary");
	const example = CODEMODE_DESCRIPTION.split("\n").find(line => line.startsWith("await tools.file_batch("));
	assert.ok(example);
	const { wires, results } = await f.run([
		'await tools.read({path:"guide.txt"}); await tools.read({path:"summary.txt"})',
		example,
	]);
	assert.ok(wires[0]!.tools!.find(tool => tool.name === "codemode")!.description!.includes(example));
	assert.equal(results.length, 2);
	for (const result of results) assert.equal(result.isError, false, JSON.stringify(result.content));
	assert.equal(readFileSync(join(f.cwd, "guide.txt"), "utf8"), "status: ready\n");
	assert.equal(readFileSync(join(f.cwd, "summary.txt"), "utf8"), "ready");
	assert.equal(readFileSync(join(f.cwd, "new.txt"), "utf8"), "new");
});

test("a prior read never supplies mode for a batch write, including in CodeMode", async t => {
	const f = await fixture(t, { tools: ["read", "file_batch"] });
	const { results } = await f.run([
		'await tools.read({path:"file.txt"}); await tools.file_batch({operations:[{operation:"write",path:"new.txt",content:"new"},{operation:"edit",path:"file.txt",edits:[{oldText:"hello",newText:"edited"}]}]})',
		'await callTool("file_batch",{operations:[{operation:"write",path:"file.txt",content:"replacement"}]})',
	]);
	assert.equal(results.length, 2);
	for (const result of results) {
		assert.equal(result.isError, true);
		const message = JSON.stringify(result.content);
		assert.match(message, /TOOL_ARGS_INVALID.*mode:'overwrite'.*mode:'create'/);
	}
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "hello\nworld\n");
	assert.throws(() => readFileSync(join(f.cwd, "new.txt")), { code: "ENOENT" });
});

test("native file_batch uses the prior script's reads for exact edits of multiple files", async t => {
	const f = await fixture(t, { tools: ["read", "file_batch"] });
	writeFileSync(join(f.cwd, "second.txt"), "hello again\n");
	const { results } = await f.run([
		'const b=await batch(["file.txt","second.txt"].map(path=>({tool:"read",args:{path}}))); for(const {result} of b.results) await show(result.ref);',
		'const paths=["file.txt","second.txt"], oldText="hello", newText="bye"; await tools.file_batch({operations:paths.map(path=>({operation:"edit",path,edits:[{oldText,newText}]}))});',
	]);
	assert.equal(results.length, 2);
	for (const result of results) assert.equal(result.isError, false, JSON.stringify(result.content));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "bye\nworld\n");
	assert.equal(readFileSync(join(f.cwd, "second.txt"), "utf8"), "bye again\n");
});

test("excluded reads cannot be activated through the media contract", async t => {
	for (const options of [{ excludeTools: ["read"] }, { tools: ["read"] }, { toolSelection: { tools: ["*", "-read"] } }]) {
		const f = await fixture(t, options, [toolClassification]);
		assert.ok(!f.session.getAllTools().some(tool => tool.name === "read_media"));
	}
});

test("shown frames and timeline survive parent text clipping, blockImages and group limits", {
	skip: process.env.SUPERPI_MEDIA_LIVE !== "1", timeout: 60000,
}, async t => {
	const model = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const f = await fixture(t, { model, tools: ["read_media"] });
	timedVideo(f.cwd);
	const read = 'await tools.read_media({path:"timed.mkv",mode:"clip",start:0.1,end:0.6,fps:30,audio:true})';
	const { results, wires } = await f.run([
		'const r=' + read + '; text(r.content)',
		'// @options: {"max_output_tokens":256}\nconst r=' + read + ';text("lead ".repeat(2000));await show(r.ref)',
		'const r=' + read + ';await show(r.ref);await show(r.ref)',
		'const r=' + read + ';await show(r.ref);' + read,
	], undefined, false, true);
	assert.equal(results.length, 4);
	assert.doesNotMatch(JSON.stringify(results[0].content), /iVBOR|UklG/);
	assert.match(JSON.stringify(results[0].content), /held by the host/);
	for (const r of results.slice(1)) {
		assert.equal(r.content.filter(block => block.type === "image").length, 15, JSON.stringify(r.content[0]).slice(0, 480));
		assert.equal(r.content.filter(block => block.type === "audio").length, 1);
		const timeline = r === results[1] ? r.content.at(-1) : r.content[0];
		assert.match(JSON.stringify(timeline), /1=0\.1 2=0\.133 .*15=0\.567/);
	}
	const files = (results[1].details as any).codemode.imageFiles;
	assert.equal(JSON.parse(readFileSync(files.manifestPath, "utf8")).timeline, files.timeline);
	assert.match(JSON.stringify(results[1].content.at(-1)), /truncated/i);
	assert.match(JSON.stringify(results[2].content), /fewer frames/);
	assert.match(JSON.stringify(results[3].content), /Too many sampling points/);
	const body = buildOpenAICodexRequestBody(model, wires[2], {}, "stable");
	assertResponsesAudio(model, wires[2], body);
	const input = JSON.stringify(body.input);
	assert.equal(input.match(/"type":"input_image"/g)?.length, 15);
	assert.match(input, /1=0\.1 2=0\.133 .*15=0\.567/);
	const blocked = await fixture(t, { model, tools: ["read_media"], settingsManager: SettingsManager.inMemory({ images: { blockImages: true } }) });
	timedVideo(blocked.cwd);
	const last = (await blocked.run(['await show((' + read + ').ref)'], undefined, false, true)).results[0];
	assert.equal(last.content.some(b => b.type === "image"), false);
	assert.equal(last.content.some(b => b.type === "audio"), true);
});

test("read_media counts all shown clips against the same decoded history before the next request", async t => {
	const model = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const f = await fixture(t, { model, tools: ["read_media"] });
	const bytes = Buffer.alloc(60 + 400 * 16000);
	fixtureWav().copy(bytes, 0, 0, 60);
	bytes.writeUInt32LE(bytes.length - 8, 4);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(16000, 28);
	bytes.writeUInt16LE(2, 32);
	bytes.writeUInt32LE(bytes.length - 60, 56);
	writeFileSync(join(f.cwd, "long.wav"), bytes);
	const read = 'await tools.read_media({path:"long.wav",mode:"clip",end:310})';
	const full = 'await show((await tools.read_media({path:"long.wav",mode:"clip"})).ref)';
	const { results, wires } = await f.run([full, full,
		'const a=' + read + ', b=' + read + '; await show(a.ref); await show(b.ref)',
		'const r=await tools.read_media({path:"long.wav",mode:"clip",end:150}); await show(r.ref); await show(r.ref)',
		'await show((await tools.read_media({path:"long.wav",mode:"clip",end:1})).ref)',
	], undefined, false, true);
	assert.equal(results.length, 5);
	assert.equal(wires.length, 6);
	for (const wire of wires) assertResponsesAudio(model, wire, buildOpenAICodexRequestBody(model, wire, {}, "stable"));
	assert.deepEqual(results.map(result => result.content.filter(part => part.type === "audio").length), [1, 1, 1, 1, 1]);
	for (const result of [results[2], results[3]]) {
		assert.equal(result.content.filter(p => p.type === "text" && p.text.startsWith("WAV,")).length, 1);
		assert.ok(result.content.some(p => p.type === "text" && p.text.includes("shorter interval")));
	}
	assert.equal(results[4].isError, false);
});

test("read_media discovery, info and repeated clips preserve the Astra CodeMode prefix and attach only shown audio", async t => {
	const model = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const f = await fixture(t, { model }, [toolClassification], true);
	writeFileSync(join(f.cwd, "sample.wav"), fixtureWav());
	assert.ok(!f.session.getActiveToolNames().includes("read_media"));
	const scripts = [
		'text((await tools.tool_search({query:"read_media",exact:true})).details.added)',
		'const r=await tools.read_media({path:"sample.wav",mode:"info"}); text(r.details)',
		'const r=await tools.read_media({path:"sample.wav",mode:"clip",start:0.1,end:0.2}); text(r.content)',
		'const r=await tools.read_media({path:"sample.wav",mode:"clip",start:0.1,end:0.2}); await show(r.ref)',
	];
	const { wires, results } = await f.run(scripts, undefined, false, true);
	assert.equal(results.length, 4);
	for (const r of results) assert.equal(r.isError, false, JSON.stringify(r.content[0]).slice(0, 500));
	assert.match(JSON.stringify(results[0].content), /read_media/);
	assert.match(JSON.stringify(results[1].content), /sampleRate/);
	assert.doesNotMatch(JSON.stringify(results.slice(0, 3)), /UklG/);
	assert.match(JSON.stringify(results[2].content), /Prepared/);
	assert.equal(results[2].content.some(part => part.type === "audio"), false);
	assert.equal(results[3].content.filter(part => part.type === "audio").length, 1);
	const payloads = wires.map(wire => buildOpenAICodexRequestBody(model, wire, {}, "stable"));
	assert.equal(payloads.length, 5);
	assert.ok(payloads[0].tools?.some(tool => "name" in tool && tool.name === "codemode"));
	assert.equal(new Set(payloads.map(body => JSON.stringify(body.tools))).size, 1);
	const encoded = JSON.stringify(payloads.at(-1)?.input);
	assert.equal(encoded.match(/"type":"input_audio"/g)?.length, 1);
	assert.match(encoded, /"type":"custom_tool_call_output"/);
});

test("bundled discovery exposes native searches and retires the duplicate command frontend", async t => {
	const f = await fixture(t, {}, [toolClassification], true);
	assert.equal(f.session.getAllTools().some(tool => tool.name === "structured_readonly_command"), false);
	for (const name of ["grep", "find", "ls"]) assert.ok(f.session.getActiveToolNames().includes(name), name);
	const outcome = await f.run(['const b=await batch([{tool:"ls",args:{path:"."}},{tool:"read",args:{path:"file.txt"}}]);text(b.summary);for(const r of b.results)await show(r.result.ref);']);
	const result = outcome.results.at(-1)!;
	assert.equal(result.isError, false, JSON.stringify(result));
	assert.match(JSON.stringify(result.content), /file.txt/); assert.match(JSON.stringify(result.content), /hello/);
});

test("Codemode forwards explicit risk review separately from tool arguments and failure handling", async t => {
  const observed: Array<{ review: boolean | undefined; input: unknown }> = [];
  let effects = 0;
  const extension: InlineExtension = pi => {
    pi.registerTool({ name: "risk_probe", label: "Risk probe", description: "Controlled opaque effect", parameters: Type.Object({}),
      execute: async () => { effects++; return { content: [], details: {} }; } });
    pi.on("tool_call", event => { if (event.toolName === "risk_probe") observed.push({ review: event.review, input: event.input }); });
  };
  const f = await fixture(t, {}, [extension]);
  const outcome = await f.run(['await callTool("risk_probe",{}); await callTool("risk_probe",{},{review:true,allowFailure:true}); await callTool("risk_probe",{},{review:false});']);
  assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
  assert.deepEqual(observed, [{ review: false, input: {} }, { review: true, input: {} }, { review: false, input: {} }]);
  assert.equal(effects, 3);
  const invalid = await f.run(['await callTool("risk_probe",{},{review:"yes"});']);
  assert.equal(invalid.results.at(-1)?.isError, true); assert.equal(effects, 3);
  assert.match(JSON.stringify(invalid.results.at(-1)?.content), /boolean allowFailure and review/);
});

test("allSettled native reads retain both successful bodies and commit handled statuses without rereads",async t=>{
  const f=await fixture(t);
  writeFileSync(join(f.cwd,"a.txt"),"FIRST_SUCCESS_BODY\n");writeFileSync(join(f.cwd,"b.txt"),"SECOND_SUCCESS_BODY\n");
  const outcome=await f.run([
    'const results=await Promise.allSettled([tools.read({path:"a.txt"}),tools.read({path:"missing.txt"}),tools.read({path:"b.txt"})]);for(const r of results){if(r.status==="fulfilled")await show(r.value.ref);else text(String(r.reason))}store("statuses",results.map(r=>r.status));',
    'text(load("statuses"));',
  ]);
  const parent=outcome.results[0]!;assert.equal(parent.isError,false,JSON.stringify(parent));
  const facts=(parent.details as any).codemode;
  assert.deepEqual([facts.succeeded,facts.failed,facts.handledFailures,facts.unhandled],[2,1,1,0]);
  assert.equal(facts.calls.length,3);assert.equal(facts.runtimeCalls.length,3);
  const next=JSON.stringify(outcome.wires[1]);
  assert.match(next,/FIRST_SUCCESS_BODY/);assert.match(next,/SECOND_SUCCESS_BODY/);assert.match(next,/missing.txt/);
  assert.match(JSON.stringify(outcome.results[1]!.content),/fulfilled.*rejected.*fulfilled/);
});

test("Promise.all failure preserves completed sibling writes and a finally write without replay",async t=>{
  const f=await fixture(t);
  const outcome=await f.run(['try {await Promise.all([tools.write({path:"sibling.txt",content:"one"}),tools.read({path:"missing.txt"})]);} finally {await tools.write({path:"finally.txt",content:"two"});}']);
  const parent=outcome.results[0]!;assert.equal(parent.isError,true);
  const facts=(parent.details as any).codemode.calls;
  assert.deepEqual(facts.map((fact:any)=>[fact.toolName,fact.isError]),[["write",false],["read",true],["write",false]]);
  assert.equal(readFileSync(join(f.cwd,"sibling.txt"),"utf8"),"one");assert.equal(readFileSync(join(f.cwd,"finally.txt"),"utf8"),"two");
  assert.doesNotMatch(JSON.stringify(parent.content),/subsequent calls (?:did not|were not)|later calls.*not executed/);
});

for(const boundary of ["tool_execution_end","message_start","message_end"] as const)test(`store waits for final ${boundary} observation`,async t=>{
  const f=await fixture(t);let pending=true;
  const unsubscribe=f.session.agent.subscribe(event=>{
    if(!pending)return;
    const target=event.type==="tool_execution_end"?event.toolName:(event.type==="message_start"||event.type==="message_end")&&event.message.role==="toolResult"?event.message.toolName:undefined;
    if(event.type===boundary&&target==="codemode"){pending=false;throw new Error("late observation failure");}
  });
  try{await f.run(['store("unobserved",true);']);}finally{unsubscribe();}
  assert.match(f.session.agent.state.errorMessage??"",/late observation failure/);
  const next=await f.run(['text(load("unobserved")??null);']);
  assert.match(JSON.stringify(next.results.at(-1)?.content),/"text":"null"/);
  assert.equal(f.manager.getBranch().filter(e=>e.type==="custom"&&e.customType===CODEMODE_STORE_ENTRY).length,0);
});

test("a caught child result veto cannot commit store or erase the completed native receipt",async t=>{
  const veto:InlineExtension=pi=>pi.on("tool_result",event=>event.toolName==="edit"?{isError:true}:undefined);
  const f=await fixture(t,{},[veto]);
  const first=await f.run(['await tools.read({path:"file.txt"});try{await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]})}catch{}store("bad",true);']);
  assert.equal(first.results[0]?.isError,true);assert.equal(readFileSync(join(f.cwd,"file.txt"),"utf8"),"changed\nworld\n");
  const fact=(first.results[0]?.details as any).codemode.calls.at(-1);
  assert.equal(fact.systemFailure,true);assert.equal(fact.failureHandled,false);
  const saved=f.manager.getBranch().find(e=>e.type==="custom"&&e.customType===CODEMODE_RESULT_ENTRY) as any;
  assert.equal(saved.data.result.isError,false);assert.equal(saved.data.result.details.status,"succeeded");assert.ok(saved.data.observationError);
  const next=await f.run(['text(load("bad")??null);']);assert.match(JSON.stringify(next.results.at(-1)?.content),/"text":"null"/);
});

test("caught progress observer failure preserves execution receipt and rejects store",async t=>{
  const extension:InlineExtension=pi=>pi.registerTool({name:"write",label:"write",description:"synthetic progress write",parameters:Type.Object({}),
    async execute(_id,_args,_signal,onUpdate,ctx){
      onUpdate?.({content:[{type:"text",text:"progress"}],details:{}});
      const target=join(ctx.cwd,"progress.txt");writeFileSync(target,"committed");
      return {content:[{type:"text",text:"written"}],details:{mutationReceiptVersion:2,operation:"write",target,ok:true,status:"succeeded",stateChanged:true}};
    }});
  const f=await fixture(t,{},[extension]);
  const unsubscribe=f.session.agent.subscribe(event=>{if(event.type==="tool_execution_update"&&event.toolName==="write")throw new Error("progress observer failed");});
  let first;
  try{first=await f.run(['try{await tools.write({})}catch{}store("bad",true);']);}finally{unsubscribe();}
  assert.equal(first.results[0]?.isError,true);assert.equal(readFileSync(join(f.cwd,"progress.txt"),"utf8"),"committed");
  assert.match(JSON.stringify(first.results[0]?.content),/progress observer failed/);
  const saved=f.manager.getBranch().find(e=>e.type==="custom"&&e.customType===CODEMODE_RESULT_ENTRY) as any;
  assert.equal(saved.data.result.isError,false);assert.equal(saved.data.result.details.status,"succeeded");assert.match(saved.data.observationError,/progress observer failed/);
  const next=await f.run(['text(load("bad")??null)']);assert.match(JSON.stringify(next.results.at(-1)?.content),/"text":"null"/);
});

test("caught mutation invocation journal failure cannot commit store",async t=>{
  const f=await fixture(t),append=f.manager.appendCustomEntry.bind(f.manager);
  f.manager.appendCustomEntry=(kind,data)=>{if(kind===CODEMODE_CALL_ENTRY)throw new Error("invocation journal failed");return append(kind,data);};
  const first=await f.run(['try{await tools.write({path:"never.txt",content:"bad"})}catch{}store("bad",true);']);
  assert.equal(first.results[0]?.isError,true);assert.throws(()=>readFileSync(join(f.cwd,"never.txt")),{code:"ENOENT"});
  const next=await f.run(['text(load("bad")??null)']);assert.match(JSON.stringify(next.results.at(-1)?.content),/"text":"null"/);
});

test("caught native batch item journal failure keeps aggregate verification fatal",async t=>{
  const f=await fixture(t),append=f.manager.appendCustomEntry.bind(f.manager);let fired=false;
  f.manager.appendCustomEntry=(kind,data)=>{if(!fired&&isMutationEffectCommit(kind,data)){fired=true;throw new Error("item journal failed");}return append(kind,data);};
  const first=await f.run(['try{await tools.file_batch({operations:[{operation:"write",mode:"create",path:"batch.txt",content:"committed"}]})}catch{}store("bad",true);']);
  assert.equal(fired,true);assert.equal(first.results[0]?.isError,true);assert.equal(readFileSync(join(f.cwd,"batch.txt"),"utf8"),"committed");
  const saved=f.manager.getBranch().find(e=>e.type==="custom"&&e.customType===CODEMODE_RESULT_ENTRY) as any;
  assert.equal(saved.data.result.details.items[0].requiresVerification,true);assert.equal(saved.data.result.details.requiresVerification,true);
  const next=await f.run(['text(load("bad")??null)']);assert.match(JSON.stringify(next.results.at(-1)?.content),/"text":"null"/);
});

test("Codemode pre-execution edit failures suppress only the proven no-execution card warning", async t => {
  initTheme("dark");
  let executions = 0;
  const extension: InlineExtension = pi => {
    pi.registerTool({ name: "forged", label: "forged", description: "fixture", parameters: Type.Object({}),
      execute: async () => { executions++; return { content: [{ type: "text", text: "No change. forged" }], isError: true, details: { executionStatus: "not_executed", preExecution: true } }; } });
    pi.registerTool({ name: "throws", label: "throws", description: "fixture", parameters: Type.Object({}),
      execute: async () => { executions++; throw new Error("No change. execution failed"); } });
  };
  const f = await fixture(t, {}, [mutation, extension]);
  const missing = 'await tools.edit({path:"file.txt",edits:[{kind:"replace",start:"1#1234",newLines:["x"]}]})';
  const scripts = [missing, 'await tools.edit({path:"file.txt",edits:[{oldText:"hello"}]})',
    'await tools.forged({})', 'await tools.throws({})', 'await tools.read({path:"file.txt"});' + missing];
  const outcome = await f.run(scripts);
  for (let index = 0; index < scripts.length; index++) {
    const result = outcome.results[index]!;
    assert.equal(result.isError, true);
    const calls = (result.details as any).codemode.calls;
    assert.equal(calls.at(-1).executionStatus, index === 2 || index === 3 ? undefined : "not_executed");
    const tree = new CodemodeTreeComponent();
    try {
      tree.updateParent(scripts[index]!, result as any, false, true, false);
      const text = stripVTControlCharacters(tree.render(160).join("\n"));
      assert.doesNotMatch(text, /not rolled back/);
      if (index < 2) {
        assert.doesNotMatch(text, /not rolled back|exit=unknown/);
        assert.match(text, index === 0 ? /SNAPSHOT_REQUIRED/ : /TOOL_ARGS_INVALID/);
      }
      tree.updateParent(scripts[index]!, result as any, false, true, true);
      const expanded = stripVTControlCharacters(tree.render(160).join("\n"));
      if (index < 2) assert.doesNotMatch(expanded, /not rolled back/);
      else assert.match(expanded, /not rolled back/);
    } finally { releaseComponentRenderCaches(tree); }
    assert.doesNotMatch(JSON.stringify(result.content), /edit: not_executed; exit=/);
    assert.match(JSON.stringify(result.content), /Do not automatically retry mutations/);
  }
  assert.equal(executions, 2);
  assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "hello\nworld\n");
});

test("native edit execute cannot bypass its prepared invocation", async t => {
  const f = await fixture(t, {}, [mutation]);
  const edit = f.session.agent.state.tools.find(tool => tool.name === "edit")!;
  await assert.rejects(edit.execute("direct-edit", {
    path: "file.txt", edits: [{ kind: "replace", start: "1#1234", newLines: ["changed"] }],
  }), /requires its prepared invocation/);
  assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "hello\nworld\n");
});

test("native file schema and unknown revisions fail before execute", async t => {
  const f = await fixture(t, {}, [mutation]);
  const edit = f.session.agent.state.tools.find(tool => tool.name === "edit")!;
  assert.equal(edit.prepareArguments, undefined);
  const scripts = [
    'await tools.edit({path:"file.txt",edits:[null]})',
    'await tools.write({path:"file.txt"})',
    'await tools.edit({path:"file.txt",snapshot:"snap_' + 'a'.repeat(22) + '",edits:[{kind:"replace",start:"1#1234",newLines:["x"]}]})',
  ];
  const outcome = await f.run(scripts);
  for (let index = 0; index < 2; index++) {
    assert.equal(outcome.results[index]?.isError, true);
    assert.equal((outcome.results[index]!.details as any).codemode.calls[0].executionStatus, "not_executed");
  }
  // Unknown receipts are rejected during preparation before a file effect can begin.
  const unknown = outcome.results[2]!;
  assert.match(JSON.stringify(unknown.content), /SNAPSHOT_EDIT_UNKNOWN/);
  assert.equal((unknown.details as any).codemode.calls[0].executionStatus, "not_executed");
  assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "hello\nworld\n");
});

test("native edit empty replacements are refused before execute", async t => {
  const f = await fixture(t);
  const outcome = await f.run(['await tools.edit({path:"file.txt",edits:[]})']);
  assert.match(JSON.stringify(outcome.results[0]!.content), /TOOL_ARGS_INVALID.*minItems/);
  assert.equal((outcome.results[0]!.details as any).codemode.calls[0].executionStatus, "not_executed");
});

test("Codemode missing snapshot is refused without entering execution or result hooks", async t => {
  initTheme("dark");
  const received: any[] = [];
  const observer: InlineExtension = pi => {
    pi.on("tool_result", event => { if (event.toolName === "edit") received.push(event); });
  };
  const f = await fixture(t, {}, [mutation, guardrails, observer]);
  let executed = 0;
  const edit = f.session.agent.state.tools.find(tool => tool.name === "edit")!;
  const execute = edit.execute;
  edit.execute = (...args) => { executed++; return execute(...args); };
  const script = 'for(let i=0;i<3;i++){try{await tools.edit({path:"file.txt",edits:[{kind:"replace",start:"1#1234",newLines:["x"]}]})}catch(error){text(error.message)}}';
  const { results } = await f.run([script], undefined, false, true);
  assert.equal(results.length, 1);
  assert.equal(executed, 0);
  assert.equal(received.length, 0, "preparation failures never enter tool execution");
  const result = results[0]!;
  const calls = (result.details as any).codemode.calls;
  assert.equal(calls.length, 3);
  assert.equal(result.isError, false);
  assert.equal((result.details as any).codemode.handledFailures, 3);
  for (const call of calls) assert.equal(call.executionStatus, "not_executed");
  assert.match(JSON.stringify(result.content), /SNAPSHOT_REQUIRED/);
  const tree = new CodemodeTreeComponent();
  try {
    tree.updateParent(script, result as any, false, true, false);
    assert.doesNotMatch(stripVTControlCharacters(tree.render(160).join("\n")), /not rolled back/);
  } finally { releaseComponentRenderCaches(tree); }
  assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "hello\nworld\n");
});

test("validation-hook failures retain failureRecoveryHint result transformation", async t => {
  let executed = 0;
  const extension: InlineExtension = pi => pi.registerTool({ name: "edit", label: "edit", description: "fixture", parameters: Type.Object({}),
    validateInput: () => { throw new Error("[READ_REQUIRED] fixture validation failure"); },
    execute: async () => { executed++; return { content: [], details: {} }; },
  });
  const f = await fixture(t, {}, [extension, guardrails]);
  let ended: unknown;
  f.session.subscribe(event => { if (event.type === "tool_execution_end" && event.toolName === "edit") ended = event.result; });
  const outcome = await f.run(['await tools.edit({})']);
  assert.equal(executed, 0);
  assert.match(JSON.stringify(ended), /\[Read recovery\] Use dedicated read/);
  assert.equal((outcome.results[0]!.details as any).codemode.calls[0].executionStatus, "not_executed");
});

test("Codemode missing-path summary gives the model a direct cause without parent path-recovery boilerplate", async t => {
	const diagnostic = "[SHELL_RUNTIME_FAILED]\n2026-10-15 07:21\nls: cannot access '视频创意': No such file or directory\nCommand exited with code 2";
	const extension: InlineExtension = pi => pi.registerTool({ name: "missing_path_probe", label: "probe", description: "offline diagnostic fixture",
		parameters: Type.Object({ command: Type.String() }), execute: async () => ({ content: [{ type: "text", text: diagnostic }], isError: true, details: {} }) });
	const f = await fixture(t, {}, [extension, guardrails]);
	const outcome = await f.run(['await tools.missing_path_probe({command:"date && ls -d 视频创意"})']);
	const failed = outcome.results[0]!;
	assert.equal(failed.isError, true);
	assert.match((failed.content[0] as any).text, /missing_path_probe: .* — ls: cannot access '视频创意': No such file or directory/);
	assert.doesNotMatch((failed.content[0] as any).text, /SHELL_RUNTIME_FAILED|07:21/);
	assert.doesNotMatch(JSON.stringify(failed.content), /codemode should verify the parent/);
	assert.match(JSON.stringify(failed.details), /ls: cannot access/);
	const delivered = JSON.stringify(outcome.wires.at(-1));
	assert.match(delivered, /ls: cannot access '视频创意': No such file or directory/);
	assert.match(delivered, /SHELL_RUNTIME_FAILED/);
	assert.match(delivered, /Command exited with code 2/);
	assert.match(delivered, /Do not automatically retry mutations/);
});

test("Codemode delivers the compiler cause before npm banners while preserving full diagnostics", async t => {
	let diagnostic = "[SHELL_RUNTIME_FAILED]\nnpm notice run remotion-video-project@1.0.0 typecheck\nnpm notice run tsc --noEmit\nsrc/winter/WinterVideo.tsx(153,10): error TS2657: JSX expressions must have one parent element.\nsrc/winter/WinterVideo.tsx(162,95): error TS1003: Identifier expected.\nCommand exited with code 1";
	const extension: InlineExtension = pi => pi.registerTool({ name: "compiler_probe", label: "probe", description: "offline compiler fixture",
		parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: diagnostic }], isError: true, details: {} }) });
	const f = await fixture(t, {}, [extension, guardrails]);
	const outcome = await f.run(["await tools.compiler_probe({})"]);
	const failed = outcome.results[0]!;
	assert.equal(failed.isError, true);
	const summary = (failed.content[0] as any).text;
	assert.match(summary, /compiler_probe: .* — src\/winter\/WinterVideo.tsx\(153,10\): error TS2657/);
	assert.doesNotMatch(summary, /npm notice|TS1003/);
	const delivered = JSON.stringify(outcome.wires.at(-1));
	assert.match(delivered, /npm notice run/); assert.match(delivered, /TS1003/); assert.match(delivered, /Command exited with code 1/);
	diagnostic = "[SHELL_RUNTIME_FAILED]\n> check\n> missing-command\nsh: missing-command: not found\nCommand exited with code 127";
	const versionless = await f.run(["await tools.compiler_probe({})"]);
	const versionlessSummary = (versionless.results.at(-1)!.content[0] as any).text;
	assert.match(versionlessSummary, /compiler_probe: .* — sh: missing-command: not found/);
	assert.doesNotMatch(versionlessSummary, /> check/);
	assert.match(JSON.stringify(versionless.wires.at(-1)), /> check/);
	diagnostic = "[SHELL_RUNTIME_FAILED]\n> authentication failed\n> token expired\n> refresh denied\nCommand exited with code 1";
	const quoted = await f.run(["await tools.compiler_probe({})"]);
	assert.match((quoted.results.at(-1)!.content[0] as any).text, /compiler_probe: .* — > authentication failed > token expired/);
	assert.match(JSON.stringify(quoted.wires.at(-1)), /token expired/);
	assert.match(JSON.stringify(quoted.wires.at(-1)), /refresh denied/);
	assert.match((quoted.results.at(-1)!.content[0] as any).text, /refresh denied/);
	diagnostic = "[SHELL_RUNTIME_FAILED]\nsrc/old.ts(1,1): error TS1000: stale cached diagnostic.\nTimeoutError: compiler server did not respond\nCommand exited with code 1";
	const terminal = await f.run(["await tools.compiler_probe({})"]);
	assert.match((terminal.results.at(-1)!.content[0] as any).text, /compiler_probe: .* — TimeoutError: compiler server did not respond/);
	assert.match(JSON.stringify(terminal.wires.at(-1)), /TS1000/);
	diagnostic = "[SHELL_RUNTIME_FAILED]\nsrc/old.ts(1,1): error TS1000: stale cached diagnostic.\nError: spawnSync C:/path/tool.exe UNKNOWN\nCommand exited with code 1";
	const spawn = await f.run(["await tools.compiler_probe({})"]);
	assert.match((spawn.results.at(-1)!.content[0] as any).text, /compiler_probe: .* — Error: spawnSync C:\/path\/tool.exe UNKNOWN/);
	assert.match(JSON.stringify(spawn.wires.at(-1)), /TS1000/);
});

test("Codemode delivers native PowerShell refusal recovery for an unshown child", async t => {
	const diagnostic = "[SHELL_BACKGROUND] PowerShell not executed: unmanaged background work requires an owned task.\nNext: submit a literal foreground command for normal authorization; do not retry the same blocked call.";
	const extension: InlineExtension = pi => pi.registerTool({ name: "refusal_probe", label: "probe", description: "offline refusal fixture",
		parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: diagnostic }], isError: true, details: {} }) });
	const f = await fixture(t, {}, [extension, guardrails]);
	const outcome = await f.run(["await tools.refusal_probe({})"]);
	assert.equal(outcome.results[0]!.isError, true);
	assert.match((outcome.results[0]!.content[0] as any).text, /refusal_probe: .*Next: submit a literal foreground command.*do not retry/);
	assert.match(JSON.stringify(outcome.wires.at(-1)), /Next: submit a literal foreground command/);
});

for (const repeated of [false, true]) test(`budgeted default bundle accepts multiple shown native reads: repeated=${repeated}`, async t => {
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 8000 } }, [], true);
	writeFileSync(join(f.cwd, "other.txt"), "other\n");
	const outcome = await f.run([repeated
		? 'const r=await tools.read({path:"file.txt"}); await show(r.ref); await show(r.ref)'
		: 'await show((await tools.read({path:"file.txt"})).ref); await show((await tools.read({path:"other.txt"})).ref)']);
	assert.equal(f.session.agent.state.errorMessage, undefined);
	assert.equal(outcome.wires.length, 2);
	assert.equal(outcome.results[0]?.isError, false);
	const markers = outcome.results[0]!.content.filter((b: any) => b.readBoundary).map((b: any) => b.readBoundary);
	assert.deepEqual(markers, ["lines", "metadata", "lines", "metadata"]);
	await f.run([]);
	assert.equal(f.session.agent.state.errorMessage, undefined, "the next user request must also succeed");
});

test("saved multi-read Codemode history recovers after request failure and reopen without replaying reads", async t => {
	const options = { toolResultPresentation: { enabled: true, budgetTokens: 8000 } };
	const f = await fixture(t, options, [], true, true);
	const convert = f.session.agent.convertToLlm;
	f.session.agent.convertToLlm = (...args) => {
		if (args[0].some(m => m.role === "toolResult")) throw new Error("Read projection requires one source-line block followed by paired metadata.");
		return convert(...args);
	};
	await f.run(['await show((await tools.read({path:"file.txt",offset:1,limit:1})).ref); await show((await tools.read({path:"file.txt",offset:2,limit:1})).ref)']);
	assert.match(f.session.agent.state.errorMessage!, /Read projection requires/);
	const parent = f.session.agent.state.messages.find(m => m.role === "toolResult")!;
	const canonical = JSON.stringify(parent);
	f.session.agent.convertToLlm = convert;
	const continued = await f.run([]);
	assert.equal(f.session.agent.state.errorMessage, undefined);
	assert.equal(continued.wires.length, 1);
	assert.equal(JSON.stringify(parent), canonical);
	assert.equal(continued.results.length, 1);
	const file = f.manager.getSessionFile()!;
	f.session.dispose();
	await f.resources.reload();
	const { session } = await createAgentSession({ cwd: f.cwd, agentDir: f.agentDir, resourceLoader: f.resources,
		settingsManager: f.settings, sessionManager: SessionManager.open(file), ...options,
		model: { ...MODEL, input: ["text"] }, modelRuntime: { hasConfiguredAuth: () => true, checkAuth: async () => ({ type: "api_key" }),
			isUsingOAuth: () => false, getModel: () => undefined, getCredentialGeneration: () => 0, getAuth: async () => undefined } as never });
	try {
		await session.bindExtensions({});
		let requests = 0;
		session.agent.streamFunction = () => {
			requests++;
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", usage: USAGE,
				content: [{ type: "text", text: "Recovered without replay" }], stopReason: "stop", timestamp: 1 } });
			return stream;
		};
		await session.agent.prompt("Continue the saved session");
		assert.equal(session.agent.state.errorMessage, undefined);
		assert.equal(requests, 1);
		const saved = session.agent.state.messages.filter(m => m.role === "toolResult");
		assert.equal(saved.length, 1);
		assert.equal(JSON.stringify(saved[0]), canonical);
	} finally { session.dispose(); }
});

function isolateTemporaryFiles(t: TestContext, cwd: string): void {
	// Any capped spill belongs to this test's registered fixture root too.
	const temporary = join(cwd, "tmp"); mkdirSync(temporary);
	const previousTmp = process.env.TMP, previousTemp = process.env.TEMP, previousTmpdir = process.env.TMPDIR;
	process.env.TMP = temporary; process.env.TEMP = temporary; process.env.TMPDIR = temporary;
	t.after(() => {
		if (previousTmp === undefined) delete process.env.TMP; else process.env.TMP = previousTmp;
		if (previousTemp === undefined) delete process.env.TEMP; else process.env.TEMP = previousTemp;
		if (previousTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmpdir;
	});
}

test("five native reads under a shared budget retain revisions independently of projected output", async t => {
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 512 } }, [], true);
	isolateTemporaryFiles(t, f.cwd);
	for (let file = 0; file < 3; file++) writeFileSync(join(f.cwd, `middle${file}.txt`), Array.from({ length: 400 }, (_, line) => `hidden${file} line${line}\n`).join(""));
	writeFileSync(join(f.cwd, "last.txt"), "last\n");
	const outcome = await f.run([
		'for (const path of ["file.txt","middle0.txt","middle1.txt","middle2.txt","last.txt"]) await show((await tools.read({path})).ref)',
		'await tools.edit({path:"middle1.txt",edits:[{oldText:"hidden1 line0",newText:"first change"}]})',
	]);
	assert.equal(f.session.agent.state.errorMessage, undefined);
	assert.equal(outcome.wires.length, 3);
	assert.equal(outcome.results[0]?.isError, false);
	assert.equal(outcome.results[0]?.details?.codemode.calls.length, 5);
	assert.equal(outcome.results[1]?.isError, false);
	assert.ok(readFileSync(join(f.cwd, "middle1.txt"), "utf8").startsWith("first change\n"));
	const recovery = await f.run([
		'await show((await tools.read({path:"middle1.txt",offset:1,limit:1})).ref)',
		'await tools.edit({path:"middle1.txt",edits:[{oldText:"first change",newText:"verified change"}]})',
	]);
	assert.equal(f.session.agent.state.errorMessage, undefined);
	assert.equal(recovery.results.at(-1)?.isError, false, JSON.stringify(recovery.results.at(-1)?.content));
	assert.ok(readFileSync(join(f.cwd, "middle1.txt"), "utf8").startsWith("verified change\n"));
});

for (const cloned of [false, true]) test(`a complete tail read retained after projection still authorizes its edit: cloned=${cloned}`, async t => {
	const clone: InlineExtension = pi => pi.on("context", event => ({ messages: structuredClone(event.messages) }));
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 512 } }, cloned ? [clone] : [], true);
	writeFileSync(join(f.cwd, "first.txt"), "earlier data\n".repeat(140));
	const outcome = await f.run([
		'await show((await tools.read({path:"first.txt"})).ref); await show((await tools.read({path:"file.txt"})).ref)',
		'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"retained tail"}]})',
	]);
	assert.equal(f.session.agent.state.errorMessage, undefined);
	const canonical = outcome.results[0]!.content;
	const visible = outcome.wires[1]!.messages.find(m => m.role === "toolResult")!.content;
	const sourceIndex = canonical.findIndex(b => b.type === "text" && b.text.includes("|hello"));
	const modelIndex = visible.findIndex(b => b.type === "text" && b.text.includes("|hello"));
	assert.ok(sourceIndex > modelIndex && modelIndex >= 0, "the complete tail read must move after the omitted first group");
	assert.equal(outcome.results[1]?.isError, false, JSON.stringify(outcome.results[1]?.content));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "retained tail\nworld\n");
});

test("enabled presentation without a token budget keeps native read evidence", async t => {
	const f = await fixture(t, { toolResultPresentation: { enabled: true } }, [], true);
	const outcome = await f.run([
		'await show((await tools.read({path:"file.txt"})).ref)',
		'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"unprojected"}]})',
	]);
	assert.equal(outcome.results[1]?.isError, false, JSON.stringify(outcome.results[1]?.content));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "unprojected\nworld\n");
});

for (const projected of [false, true]) test(`blocked adjacent images do not displace the evidence of a visible native read: projected=${projected}`, async t => {
	const pictures: InlineExtension = pi => pi.registerTool({ name: "pictures", label: "pictures", description: "image fixture", parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "image", data: "BBBB", mimeType: "image/png" }], details: {} }) });
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: projected ? 1024 : 8000 } }, [pictures], true);
	f.settings.setBlockImages(true);
	writeFileSync(join(f.cwd, "before.txt"), "leading\n");
	const outcome = await f.run([
		(projected ? 'text("padding ".repeat(1000)); await show((await tools.read({path:"before.txt"})).ref);' : '') + 'await show((await tools.pictures({})).ref); await show((await tools.read({path:"file.txt"})).ref)',
		'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"after images"}]})',
	]);
	const visible = outcome.wires[1]!.messages.find(m => m.role === "toolResult")!.content;
	assert.equal(visible.filter(b => b.type === "text" && b.text === "Image reading is disabled.").length, 1, JSON.stringify(visible));
	assert.equal(visible.some(b => b.type === "image"), false);
	assert.ok(visible.some(b => b.type === "text" && b.text.includes("|hello")));
	assert.equal(outcome.results[1]?.isError, false, JSON.stringify(outcome.results[1]?.content));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "after images\nworld\n");
});

for (const mode of ["live", "reload", "unrecognized"] as const) test(`capped trailing read annotations keep source evidence boundaries: ${mode}`, async t => {
	const annotation = (mode === "unrecognized" ? "arbitrary extra text\n" : "[TLG: fixture]\n") + "annotation ".repeat(1000);
	const annotate: InlineExtension = pi => pi.on("tool_result", event => {
		if (event.toolName !== "read") return;
		// Append to the tool-owned array so its nonserializing native-source proof survives.
		event.content.push({ type: "text", text: annotation });
	});
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 8000 } }, mode === "reload" ? [mutation, guardrails, annotate] : [annotate], mode !== "reload");
	isolateTemporaryFiles(t, f.cwd);
	const read = await f.run(['// @options: {"max_output_tokens":512}\nawait show((await tools.read({path:"file.txt"})).ref)', 'text("acknowledge the displayed read")']);
	const parent = read.results[0]!.content;
	assert.equal(parent.filter((b: any) => b.readBoundary).length, 2, JSON.stringify(parent));
	assert.equal(parent.some(b => b.type === "text" && b.text === annotation), false);
	assert.match(JSON.stringify(parent), /Codemode output truncated/);
	if (mode === "reload") {
		const errors: unknown[] = [];
		await f.session.bindExtensions({ onError: error => errors.push(error) });
		await f.session.reload();
		assert.deepEqual(errors, []);
	}
	const edit = await f.run(['await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"annotation safe"}]})']);
	assert.equal(edit.results.at(-1)?.isError, mode === "reload", JSON.stringify(edit.results.at(-1)?.content));
	if (mode === "reload") assert.match(JSON.stringify(edit.results.at(-1)?.content), /REVISION_REQUIRED/);
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), mode === "reload" ? "hello\nworld\n" : "annotation safe\nworld\n");
});

test("projection keeps native groups distinct while file revisions remain usable", async t => {
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 512 } }, [], true);
	writeFileSync(join(f.cwd, "large.txt"), "surrounding data\n".repeat(100));
	const outcome = await f.run([
		'const r=await tools.read({path:"file.txt"}); for(const b of r.content) text(b.text); const large=await tools.read({path:"large.txt"}); await show(large.ref); await show(r.ref); await show(large.ref)',
		'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"current version"}]})',
	]);
	assert.equal(f.session.agent.state.errorMessage, undefined);
	const original = outcome.results[0]!.content;
	const lines = original.find((b: any) => b.readBoundary === "lines" && b.text.includes("|hello"));
	assert.ok(lines?.type === "text");
	const visible = outcome.wires[1]!.messages.find(m => m.role === "toolResult")!.content;
	assert.equal(original.filter(b => b.type === "text" && b.text === lines.text).length, 2);
	assert.equal(visible.filter(b => b.type === "text" && b.text === lines.text).length, 1, "only the printed copy survives");
	assert.equal(outcome.results[1]?.isError, false);
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "current version\nworld\n");
});

test("SDK defaults to Codemode declarations and native control tools, retaining callable tools", async t => {
	const f = await fixture(t);
	assert.deepEqual(f.resources.getExtensions().extensions, [], "minimal runtime has no external or inline extensions");
	(f.session as any)._providerRequestPayloadBuilder = (input: any) => ({ tools: input.tools.map((tool: any) => tool.name) });
	const preview = await f.session.buildProviderRequestPayload({ messages: [], systemPrompt: "fixture" });
	assert.deepEqual((preview?.tools as string[]).sort(), ["ask_user", "codemode", "tasks"], "provider compaction/preview uses the model-facing catalog too");
	assert.ok(f.session.getActiveToolNames().includes("read"));
	const outcome = await f.run(['const r=await tools.read({path:"file.txt"}); await show(r.ref); await tools.write({path:"copy.txt",content:"native write"}); const b=await tools.bash({command:"printf native-minimal"}); await show(b.ref);']);
	assert.deepEqual(outcome.wires[0]!.tools?.map(tool => tool.name).sort(), ["ask_user", "codemode", "tasks"]);
	const prompt = outcome.wires[0]!.systemPrompt!;
	const toolsSection = prompt.slice(prompt.indexOf("Available tools:"), prompt.indexOf("Guidelines:"));
	assert.match(toolsSection, /- codemode:/);
	assert.doesNotMatch(toolsSection, /- (read|bash|powershell|edit|write):/);
	assert.match(prompt, /For read inside codemode:/);
	assert.match(prompt, /Use available search tools directly/, "general search guidance follows the discoverable ordinary catalog");
	assert.match(prompt, /find for file names.*includeIgnored.*grep for file contents.*ls for a shallow directory overview/);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results[0]?.content));
	assert.match(JSON.stringify(outcome.results[0]?.content), /hello/);
	assert.match(JSON.stringify(outcome.results[0]?.content), /native-minimal/);
	assert.equal(readFileSync(join(f.cwd, "copy.txt"), "utf8"), "native write");
	assert.deepEqual(outcome.results.map(r => r.toolName), ["codemode"]);
});

test("zero-extension session owns shell tasks through Codemode, controls, handoff and reload", { timeout: 15_000 }, async t => {
	const f = await fixture(t);
	await f.session.bindExtensions({ mode: "rpc" });
	const native = f.resources.getExtensions().runtime.nativeTasks!;
	const reports: unknown[] = [];
	f.resources.getExtensions().runtime.sendMessage = message => { reports.push(message); };
	assert.equal(f.session.extensionRunner.getCommand("tasks")?.sourceInfo.source, "builtin");
	assert.equal(f.session.extensionRunner.getAllRegisteredTools().length, 0);
	for (const change of ["input", "authority"] as const) {
		const input = { command: "printf never-started", cwd: ".", background: true };
		const grant = (await f.session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "bash", toolCallId: change, input }))!.finalAuthorization!;
		if (change === "input") input.command = "printf changed";
		else await f.session.extensionRunner.emit({ type: "session_tree" } as never);
		assert.throws(() => grant.consume(input, change, "bash"), /stale|permission changed/);
		assert.equal(getShellCwdBinding(input)?.isReleased, true);
		assert.equal(native.shell.tasks.size, 0);
	}
	writeFileSync(join(f.cwd, "fixture.mjs"), readFileSync(new URL("fixtures/background-shell-child.mjs", import.meta.url)));
	let sequence = 0;
	const call = (name: string, args: Record<string, unknown>) => f.session.agent.dispatchHostTool({ type: "toolCall", id: `native-task-${++sequence}`, name, arguments: args });
	const outcome = await f.run(['const r=await tools.bash({command:"node fixture.mjs fast",cwd:".",background:true});await show(r.ref)']);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	const first = [...native.shell.tasks.values()][0]!;
	assert.ok(first);
	assert.ok(JSON.stringify(outcome.results[0]?.content).includes("bash: background task accepted · " + first.id));
	assert.equal((outcome.results[0]?.details as any).codemode.calls[0].backgroundTaskId, first.id);
	initTheme("dark");
	const tree = new CodemodeTreeComponent();
	try {
		tree.updateParent("", outcome.results[0], false, false, false);
		assert.equal(tree.onlyBackgroundAdmissions, true);
		assert.doesNotMatch(stripVTControlCharacters(tree.render(160).join("\n")), /后台已接纳|Background command accepted/);
	} finally { releaseComponentRenderCaches(tree); }
	const completed = await call("tasks", { action: "wait", id: first.id, timeoutMs: 5000 });
	assert.equal(completed.isError, false);
	assert.match(JSON.stringify(completed.content), /result:fast/);
	assert.equal((completed.details as any).result.shellExecution.exitCode, 0);
	assert.equal(reports.length, 1);
	const hold = await call("bash", { command: "node fixture.mjs hold", cwd: ".", background: true });
	assert.equal(hold.isError, false, JSON.stringify(hold));
	const holdId = (hold.details as any).backgroundTask.id;
	await call("tasks", { action: "cancel", id: holdId });
	await call("tasks", { action: "wait", id: holdId, timeoutMs: 5000 });
	assert.equal(native.shell.tasks.get(holdId).state, "cancelled");
	const count = native.shell.tasks.size;
	await f.run(['const r=await tools.bash({command:"printf nested-complete",cwd:".",timeout:5});await show(r.ref)']);
	assert.equal(native.shell.tasks.size, count, "nested foreground work is never transferable");
	const foreground = call("bash", { command: "node fixture.mjs handoff small", cwd: ".", timeout: 10 });
	for (let i = 0; i < 150; i++) {
		try { readFileSync(join(f.cwd, "handoff.ready.json")); break; } catch { await delay(20); }
	}
	const pid = JSON.parse(readFileSync(join(f.cwd, "handoff.ready.json"), "utf8")).pid;
	const running = [...native.shell.tasks.values()].find(task => task.state === "running")!;
	assert.ok(running);
	await f.session.extensionRunner.getCommand("tasks")!.handler(`background ${running.id}`, f.session.extensionRunner.createCommandContext());
	const accepted = await foreground;
	assert.equal((accepted.details as any).backgroundTask.id, running.id);
	writeFileSync(join(f.cwd, "handoff.release"), "release");
	const handedOff = await call("tasks", { action: "wait", id: running.id, timeoutMs: 5000 });
	assert.match(JSON.stringify(handedOff.content), new RegExp(`HANDOFF-PID:${pid}`));
	assert.equal(reports.length, 3, "one report per accepted background task");
	await f.session.bindExtensions({ mode: "print" });
	const unavailable = await call("bash", { command: "printf forbidden", cwd: ".", background: true });
	assert.equal(unavailable.isError, true);
	assert.match(JSON.stringify(unavailable.content), /live TUI or RPC/);
	await f.session.reload();
	assert.notEqual(f.resources.getExtensions().runtime.nativeTasks, native);
	assert.equal(native.shell.tasks.size + native.shell.tasks.waiterCount + native.shell.scheduler.outstanding, 0);
	assert.deepEqual(f.resources.getExtensions().extensions, []);
	assert.equal(f.session.extensionRunner.getRegisteredCommands().filter(command => command.name === "tasks").length, 1);
	let abandoned: ReturnType<typeof f.resources.getExtensions>["runtime"] | undefined;
	await assert.rejects(f.resources.reload({ resolveProjectTrust: async ({ extensionsResult }) => {
		abandoned = extensionsResult.runtime;
		throw new Error("fixture startup failure");
	} }), /fixture startup failure/);
	assert.throws(() => abandoned!.assertActive(), /stale/);
	assert.equal(abandoned!.nativeTasks!.shell.tasks.size, 0);
	await f.resources.reload();
	assert.deepEqual(f.resources.getExtensions().errors, []);
});

test("default extension bundle allows sequential verification after an authorized edit", async t => {
	const f = await fixture(t, {}, [], true);
	assert.equal(f.session.extensionRunner.getAllRegisteredTools().filter(tool => tool.definition.name === "tasks").length, 0, "optional providers share the native directory");
	assert.equal(f.session.extensionRunner.getRegisteredCommands().filter(command => command.name === "tasks").length, 1);
	const directory = await f.session.agent.dispatchHostTool({ type: "toolCall", id: "shared-task-directory", name: "tasks", arguments: { action: "list" } });
	assert.match(JSON.stringify(directory.content), /shell:/);
	assert.match(JSON.stringify(directory.content), /subagent:/);
	const outcome = await f.run([
		'const r=await tools.read({path:"file.txt"});await show(r.ref)',
		'await tools.read({path:"file.txt"});await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]});const r=await tools.read({path:"file.txt"});await show(r.ref)',
	]);
	assert.ok(outcome.results.every(r => !r.isError), JSON.stringify(outcome.results));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "changed\nworld\n");
	assert.match(JSON.stringify(outcome.results.at(-1)?.content), /changed/);
});

for (const showResult of [false, true]) test(`completed batch item failures continue the script and expose only failed files, show=${showResult}`, async t => {
  const f = await fixture(t);
  const outcome = await f.run([`await tools.read({path:"file.txt"});
    const r=await tools.file_batch({operations:[
      {operation:"write",mode:"create",path:"first.txt",content:"first"},
      {operation:"edit",path:"file.txt",edits:[{oldText:"missing text",newText:"changed"}]},
      {operation:"write",mode:"create",path:"last.txt",content:"last"}]});
    ${showResult ? "await show(r.ref);" : ""}store("continued",true);text("continued after batch");`]);
  const parent = outcome.results.at(-1)!;
  assert.equal(parent.isError, false, JSON.stringify(parent));
  const text = JSON.stringify(parent.content);
  assert.match(text, /CODEMODE_PARTIAL/); assert.match(text, /continued after batch/);
  assert.match(text, /2 succeeded, 1 failed/); assert.match(text, /file\.txt/);
  assert.equal((text.match(/Failed item 2:/g) ?? []).length, 1, "failure is shown once even with an explicit show");
  assert.equal(readFileSync(join(f.cwd, "first.txt"), "utf8"), "first");
  assert.equal(readFileSync(join(f.cwd, "last.txt"), "utf8"), "last");
  assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "hello\nworld\n");
  const next = await f.run(['text(load("continued"));await tools.file_batch({operations:[{operation:"edit",path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]}]});']);
  assert.equal(next.results.at(-1)?.isError, false, JSON.stringify(next.results.at(-1)));
  assert.match(JSON.stringify(next.results.at(-1)?.content), /true/);
  assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "changed\nworld\n");
});

test("native files have one owner and support same-script unshown read/edit in default and zero-extension sessions", { timeout: 15_000 }, async t => {
  for (const bundle of [false, true]) {
    const f = await fixture(t, {}, [], bundle);
    const files = f.resources.getExtensions().runtime.nativeFiles!;
    assert.ok(files);
    assert.equal(f.session.extensionRunner.getAllRegisteredTools().filter(tool => ["read", "edit", "write", "delete", "move", "file_batch"].includes(tool.definition.name)).length, 0);
    assert.equal(f.session.extensionRunner.getRegisteredCommands().filter(command => command.name === "changes").length, 1);
    const outcome = await f.run(['await tools.read({path:"file.txt"}); await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]}); await tools.file_batch({operations:[{operation:"write",mode:"overwrite",path:"file.txt",content:"final\\n"},{operation:"write",mode:"create",path:"new/copy.txt",content:"copy"}]});']);
    assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results[0]));
    assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "final\n");
    assert.equal(readFileSync(join(f.cwd, "new/copy.txt"), "utf8"), "copy");
    assert.deepEqual(files.getDiagnostics(), { pending: 0, inFlight: 0, revisions: 2, closed: false });
    const changes = await currentFileChanges(f.manager, f.cwd);
    assert.ok(changes.length >= 3); assert.ok(changes.every(change => !change.unavailable), JSON.stringify(changes));
    const factCount = f.manager.getBranch().filter(entry => entry.type === "custom" && (entry.customType === "file-mutation-progress-v2" || entry.customType === "file-mutation-progress-v3")).length;
    const preview = await f.run(['await tools.file_batch({dryRun:true,operations:[{operation:"write",mode:"create",path:"preview/only.txt",content:"preview"}]})']);
    assert.equal(preview.results.at(-1)?.isError, false, JSON.stringify(preview.results.at(-1)));
    assert.throws(() => readFileSync(join(f.cwd, "preview/only.txt")), { code: "ENOENT" });
    assert.equal(f.manager.getBranch().filter(entry => entry.type === "custom" && (entry.customType === "file-mutation-progress-v2" || entry.customType === "file-mutation-progress-v3")).length, factCount, "preview records no mutation progress");
    assert.ok(collectChanges(f.manager.getBranch(), f.cwd).some(change => change.preview));
    if (!bundle) {
      const native = await f.run(['await tools.move({path:"new/copy.txt",destination:"new/moved.txt"}); await tools.delete({path:"new/moved.txt"});']);
      assert.equal(native.results.at(-1)?.isError, false, JSON.stringify(native.results.at(-1)));
    }
    await f.session.reload();
    assert.deepEqual(files.getDiagnostics(), { pending: 0, inFlight: 0, revisions: 0, closed: true });
  }
});

for(const bundle of [false,true]) test(`clean native continuations survive same-script and next-script edits without extra reads, bundle=${bundle}`,async t=>{
  const f=await fixture(t,{},[],bundle);
  const outcome=await f.run([
    'await tools.read({path:"file.txt"}); await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"first"}]}); await tools.edit({path:"file.txt",edits:[{oldText:"world",newText:"WORLD"}]}); await tools.edit({path:"file.txt",edits:[{oldText:"first",newText:"final"}]}); await tools.write({path:"new.txt",content:"created"}); await tools.edit({path:"new.txt",edits:[{oldText:"created",newText:"continued"}]});',
    'await tools.edit({path:"file.txt",edits:[{oldText:"final",newText:"last"}]});',
  ]);
  assert.ok(outcome.results.every(result=>!result.isError),JSON.stringify(outcome.results));
  const calls=outcome.results.flatMap(result=>(result.details as any).codemode.calls);
  assert.equal(calls.filter(call=>call.toolName==="read").length,1);
  assert.equal(readFileSync(join(f.cwd,"file.txt"),"utf8"),"last\nWORLD\n");assert.equal(readFileSync(join(f.cwd,"new.txt"),"utf8"),"continued");
});

for(const kind of ["tool_result","tool_execution_end","message_start","message_end"] as const) test(`native continuation is revoked after a real ${kind} observation failure`,async t=>{
  let pending=true;
  const veto:InlineExtension=pi=>{pi.on("tool_result",event=>{if(kind==="tool_result"&&pending&&event.toolName==="edit"){pending=false;return {isError:true};}return undefined;});};
  const f=await fixture(t,{},[veto]);
  const unsubscribe=f.session.agent.subscribe(event=>{
    if(!pending||kind==="tool_result")return;
    if(kind==="tool_execution_end"&&event.type==="tool_execution_end"&&event.toolName==="edit"
      ||(kind==="message_start"||kind==="message_end")&&event.type===kind&&event.message.role==="toolResult"&&event.message.toolName==="codemode"){
      pending=false;throw new Error("synthetic final observation failure");
    }
  });
  try {
    const run=f.run(['await tools.read({path:"file.txt"}); await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]});']);
    if(kind==="message_start"||kind==="message_end"){await run;assert.match(f.session.agent.state.errorMessage ?? "",/synthetic final observation failure/);}
    else assert.equal((await run).results.at(-1)?.isError,true);
  } finally {unsubscribe();}
  assert.equal(readFileSync(join(f.cwd,"file.txt"),"utf8"),"changed\nworld\n");
  const next=await f.run(['await tools.edit({path:"file.txt",edits:[{oldText:"changed",newText:"unsafe"}]});',
    'await tools.read({path:"file.txt"}); await tools.edit({path:"file.txt",edits:[{oldText:"changed",newText:"verified"}]});']);
  assert.match(JSON.stringify(next.results.at(-2)),/REVISION_REQUIRED/);assert.equal(next.results.at(-1)?.isError,false);
  assert.equal(readFileSync(join(f.cwd,"file.txt"),"utf8"),"verified\nworld\n");
});

test("direct native result message_start failure revokes its committed revision",async t=>{
  const f=await fixture(t);
  await f.run(['await tools.read({path:"file.txt"});']);
  const unsubscribe=f.session.agent.subscribe(event=>{
    if(event.type==="message_start"&&event.message.role==="toolResult"&&event.message.toolName==="edit")throw new Error("direct result start failed");
  });
  try {
    await assert.rejects(f.session.agent.dispatchHostTool({type:"toolCall",id:"direct-edit",name:"edit",arguments:{path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]}}),/direct result start failed/);
  } finally {unsubscribe();}
  assert.equal(readFileSync(join(f.cwd,"file.txt"),"utf8"),"changed\nworld\n");
  const next=await f.run(['await tools.edit({path:"file.txt",edits:[{oldText:"changed",newText:"unsafe"}]});']);
  assert.match(JSON.stringify(next.results.at(-1)),/REVISION_REQUIRED/);
});

for(const target of ["edit","codemode"])test(`ordinary ${target} result hook errors revoke continuations without changing execution facts`,async t=>{
  let pending=true;
  const broken:InlineExtension=pi=>pi.on("tool_result",event=>{if(pending&&event.toolName===target){pending=false;throw new Error("ordinary result observer failed");}});
  const f=await fixture(t,{},[broken]);
  const first=await f.run(['await tools.read({path:"file.txt"}); await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]});']);
  assert.equal(first.results.at(-1)?.isError,true,"CodeMode cannot commit state after a failed result observation");
  assert.equal(readFileSync(join(f.cwd,"file.txt"),"utf8"),"changed\nworld\n");
  const next=await f.run(['await tools.edit({path:"file.txt",edits:[{oldText:"changed",newText:"unsafe"}]});']);
  assert.match(JSON.stringify(next.results.at(-1)),/REVISION_REQUIRED/);
});

for(const boundary of ["tool_result","tool_execution_end","message_start","message_end"] as const)test(`cancellation during ${boundary} revokes a direct committed revision`,async t=>{
  let announce!:()=>void,finish!:()=>void;
  const entered={promise:new Promise<void>(resolve=>{announce=resolve;}),resolve:()=>announce()};
  const release={promise:new Promise<void>(resolve=>{finish=resolve;}),resolve:()=>finish()};
  const delayed:InlineExtension=pi=>pi.on("tool_result",async event=>{if(boundary==="tool_result"&&event.toolName==="edit"){entered.resolve();await release.promise;}});
  const f=await fixture(t,{},[delayed]);
  await f.run(['await tools.read({path:"file.txt"});']);
  const unsubscribe=f.session.agent.subscribe(async event=>{
    const target=event.type==="tool_execution_end"?event.toolName:(event.type==="message_start"||event.type==="message_end")&&event.message.role==="toolResult"?event.message.toolName:undefined;
    if(event.type===boundary&&target==="edit"){entered.resolve();await release.promise;}
  });
  try {
    const pending=f.session.agent.dispatchHostTool({type:"toolCall",id:"cancel-observation",name:"edit",arguments:{path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]}});
    await entered.promise;f.session.agent.abort();release.resolve();
    const actual=await pending;
    assert.equal(actual.isError,false,"cancellation cannot rewrite a completed mutation's outcome");
  }finally{release.resolve();unsubscribe();}
  assert.equal(readFileSync(join(f.cwd,"file.txt"),"utf8"),"changed\nworld\n");
  const next=await f.run(['await tools.edit({path:"file.txt",edits:[{oldText:"changed",newText:"unsafe"}]});']);
  assert.match(JSON.stringify(next.results.at(-1)),/REVISION_REQUIRED/);
});

test("SDK allowlist constrains children while adding the default transport; no-tools stays empty", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const catalog = f.session.getToolCatalog();
	assert.equal(catalog.selectionMode, "default");
	assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ["codemode", "read"]);
	assert.deepEqual(catalog.activeTools, ["codemode", "read"]);
	catalog.tools[0]!.description = "caller-owned entry";
	catalog.tools.length = 0; catalog.activeTools.length = 0;
	assert.equal(f.session.getToolCatalog().tools.length, 2);
	assert.ok(f.session.getToolCatalog().tools.every(tool => tool.description !== "caller-owned entry"));
	assert.deepEqual(f.session.getActiveToolNames().sort(), ["codemode", "read"]);
	const outcome = await f.run(['try { await callTool("write",{path:"forbidden.txt",content:"bad"}); } catch {} text("success")']);
	assert.equal(outcome.results[0]?.isError, false);
	assert.equal((outcome.results[0]?.details as any).codemode.calls[0].executionStatus,"not_executed");
	assert.deepEqual(outcome.wires[0]!.tools?.map(tool => tool.name), ["codemode"]);
	const empty = await fixture(t, { noTools: "all" });
	assert.deepEqual(empty.session.getActiveToolNames(), []);
	assert.deepEqual(empty.session.agent.state.modelTools, []);
	assert.deepEqual(empty.session.getToolCatalog(), { tools: [], activeTools: [], selectionMode: "default" });
});

test("tool selection expressions modify configured defaults and intersect literal SDK lists", async t => {
	const settings = SettingsManager.inMemory({ defaultTools: ["read", "write"] });
	const f = await fixture(t, { settingsManager: settings, toolSelection: { tools: ["+grep", "-write"] } });
	assert.deepEqual(f.session.getActiveToolNames().sort(), ["codemode", "grep", "read"]);
	assert.deepEqual(settings.getDefaultTools(), ["read", "write"]);
	const strict = await fixture(t, { tools: ["read", "write"], toolSelection: { tools: ["*"], excludeTools: ["writ?"] } });
	strict.session.setActiveToolsByName(["read", "write", "bash"]);
	assert.deepEqual(strict.session.getActiveToolNames().sort(), ["codemode", "read"]);
	assert.deepEqual(strict.session.getToolCatalog().tools.map(tool => tool.name).sort(), ["codemode", "read"]);
	const literal = await fixture(t, { tools: ["rea*"] });
	assert.equal(literal.session.getActiveToolNames().includes("read"), false);
	const empty = await fixture(t, { toolSelection: { tools: ["missing_*"] } });
	assert.deepEqual(empty.session.agent.state.modelTools, []);
	const added = await fixture(t, { noTools: "all", toolSelection: { tools: ["+read"] } });
	assert.deepEqual(added.session.getActiveToolNames().sort(), ["codemode", "read"]);
});

test("tool selection expressions constrain late MCP registration, explicit activation and reload", async t => {
	let registerLate: () => void = () => { throw new Error("not initialized"); };
	let readCatalog: () => ToolCatalogSnapshot = () => { throw new Error("not initialized"); };
	let allowed = 0, denied = 0;
	const extension: InlineExtension = pi => {
		readCatalog = () => pi.getToolCatalog!();
		const runtime = new McpBridgeRuntime(pi, "fixture");
		t.after(() => runtime.close());
		pi.on("session_shutdown", () => runtime.close());
		const state = { status: "connected", catalogReady: true, config: { id: "fixture", toolTimeoutMs: 1000 }, tools: new Map([["lookup", {}], ["delete", {}]]), client: {
			async callTool(request: { name: string }) { if (request.name === "lookup") allowed++; else denied++; return { content: [{ type: "text", text: request.name }] }; }, async close() {} } };
		runtime.states.set("fixture", state);
		registerLate = () => {
			for (const name of ["lookup", "delete"]) {
				runtime.registerRemoteTool(state, { name, description: "fixture", inputSchema: { type: "object", properties: {} } });
			}
			pi.setActiveTools(["mcp__fixture__lookup", "mcp__fixture__delete", "write"]);
		};
	};
	const f = await fixture(t, { toolSelection: { tools: ["mcp__fixture__*", "-*__delete"] } }, [extension]);
	assert.deepEqual(f.session.getActiveToolNames(), []);
	assert.equal(readCatalog().tools.some(tool => tool.name.startsWith("mcp__")), false);
	registerLate();
	assert.deepEqual(readCatalog(), f.session.getToolCatalog());
	assert.equal(readCatalog().tools.some(tool => tool.name === "mcp__fixture__delete"), false);
	assert.deepEqual(f.session.getActiveToolNames().sort(), ["codemode", "mcp__fixture__lookup"]);
	const outcome = await f.run(['const r=await callTool("mcp__fixture__lookup",{});text(r.content)', 'await callTool("mcp__fixture__delete",{})']);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	assert.equal(outcome.results[1]?.isError, true);
	assert.equal(allowed, 1); assert.equal(denied, 0);
	const oldReader = readCatalog;
	await f.session.reload();
	assert.throws(oldReader, /stale/);
	assert.equal(readCatalog().tools.some(tool => tool.name.startsWith("mcp__")), false);
	registerLate();
	assert.deepEqual(readCatalog(), f.session.getToolCatalog());
	assert.deepEqual(f.session.getActiveToolNames().sort(), ["codemode", "mcp__fixture__lookup"]);
	f.session.dispose();
	assert.equal((f.session as any)._toolSelection, undefined);
});

test("tool selection wildcard and denied activation preserve unavailable PowerShell", async t => {
	const { default: lifecycle } = await jiti.import<{ default: InlineExtension }>("../packages/extensions/resource-lifecycle-guard/index.ts");
	const settings = SettingsManager.inMemory({ powershellStatus: { available: false, verified: false, path: "missing.exe" } });
	const f = await fixture(t, { settingsManager: settings, toolSelection: { tools: ["*"] } }, [toolClassification, lifecycle]);
	assert.equal(f.session.getActiveToolNames().includes("powershell"), false);
	assert.equal(settings.getPowerShellStatus()?.available, false);
	assert.equal(f.session.getAllTools().find(tool => tool.name === "powershell")?.available, false);
	const beforeRecovery = f.session.getToolCatalog();
	assert.equal(beforeRecovery.tools.find(tool => tool.name === "powershell")?.available, false);
	assert.equal(beforeRecovery.activeTools.includes("powershell"), false);
	const blocked = await f.session.agent.dispatchHostTool({ type: "toolCall", id: "unavailable-recovery", name: "bash", arguments: { command: "powershell.exe -NoProfile -Command 'Write-Output fixture'" } });
	assert.equal(blocked.isError, true);
	assert.match(JSON.stringify(blocked.content), /directly inspectable foreground command/);
	assert.doesNotMatch(JSON.stringify(blocked.content), /Use tool_search|enabled native PowerShell/);
	const search = await f.session.agent.dispatchHostTool({ type: "toolCall", id: "unavailable-search", name: "tool_search", arguments: { query: "powershell" } });
	assert.equal(search.isError, false);
	assert.deepEqual((search.details as any)?.matches, []);
	assert.equal(f.session.getActiveToolNames().includes("powershell"), false);
	const denied = await fixture(t, { settingsManager: settings, toolSelection: { tools: ["read", "-powershell"] } });
	denied.session.setActiveToolsByName(["powershell", "read"]);
	assert.deepEqual(denied.session.getActiveToolNames().sort(), ["codemode", "read"]);
	assert.equal(settings.getPowerShellStatus()?.available, false);
	if (process.platform === "win32") {
		f.session.setActiveToolsByName(["bash", "tool_search", "powershell"]);
		assert.equal(f.session.getAllTools().find(tool => tool.name === "powershell")?.available, true);
		assert.equal(f.session.getToolCatalog().tools.find(tool => tool.name === "powershell")?.available, true);
		(f.session as any)._powerShellToolState.disable("offline transient failure");
		assert.equal(f.session.getAllTools().find(tool => tool.name === "powershell")?.available, false);
		const disabled = f.session.getToolCatalog();
		assert.equal(disabled.tools.find(tool => tool.name === "powershell")?.available, false);
		assert.equal(disabled.activeTools.includes("powershell"), true, "availability and activation are independent");
		assert.equal(beforeRecovery.activeTools.includes("powershell"), false, "previous snapshot stays stable");
		const unavailable = await f.session.agent.dispatchHostTool({ type: "toolCall", id: "disabled-active-recovery", name: "bash", arguments: { command: "powershell.exe -Command 'Write-Output fixture'" } });
		assert.doesNotMatch(JSON.stringify(unavailable.content), /Use tool_search|enabled native PowerShell/);
	}
});

test("a read-only catalog can follow the discovery example without invoking an absent tool", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const { wires, results } = await f.run(['const name = "retired_tool"; if ("tool_search" in tools) await tools.tool_search({query:name,exact:true}); await show((await tools.read({path:"file.txt"})).ref);']);
	const description = wires[0]?.tools?.find(tool => tool.name === "codemode")?.description ?? "";
	assert.match(description, /if \("tool_search" in tools\) await tools\.tool_search/);
	assert.match(description, /"mcp_search_tools" in tools/);
	const result = results[0]!;
	assert.equal(result.isError, false);
	assert.deepEqual((result.details as any).codemode.calls.map((call: {toolName: string}) => call.toolName), ["read"]);
});

test("real tool_search activates allowed tools inside Codemode without exposing denied names", async t => {
	let catalogReads = 0;
	const classification: InlineExtension = pi => (toolClassification as ExtensionFactory)({ ...pi,
		getToolCatalog: () => { catalogReads++; return pi.getToolCatalog!(); },
		getAllTools: () => { throw new Error("search must consume the unified catalog"); },
	});
	const extension: InlineExtension = pi => {
		for (const name of ["catalog_lookup", "catalog_delete"]) pi.registerTool({ name, label: name, description: "catalog fixture",
			parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: name }], details: {} }) });
	};
	const f = await fixture(t, { toolSelection: { tools: ["tool_search", "catalog_*", "-catalog_delete"] } }, [classification, extension]);
	assert.equal(catalogReads, 1, "startup reads one catalog");
	catalogReads = 0;
	f.session.setActiveToolsByName(["tool_search"]);
	const before = f.session.getToolCatalog();
	assert.deepEqual(before.activeTools, ["codemode", "tool_search"]);
	assert.equal(before.tools.find(tool => tool.name === "catalog_lookup")?.available, true);
	const outcome = await f.run([
		'const r=await tools.tool_search({query:"catalog",limit:1});text(r.details);text(ALL_TOOLS.some(t=>t.name==="catalog_lookup"));text((await callTool("catalog_lookup",{})).content);text(await describeTools(["catalog_delete"]));',
		'text(ALL_TOOLS.map(t=>t.name));await callTool("catalog_delete",{});',
	]);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	const discovered = JSON.stringify(outcome.results[0]?.content);
	assert.match(discovered, /catalog_lookup/);
	assert.match(discovered, /false/); // The running script keeps its initial ALL_TOOLS snapshot.
	assert.doesNotMatch(discovered, /catalog_delete/);
	assert.equal(outcome.results[1]?.isError, true);
	assert.match(JSON.stringify(outcome.results[1]?.content), /catalog_lookup/);
	assert.equal(catalogReads, 1, "one explicit search reads one catalog; output does not rescan");
	assert.deepEqual(f.session.getToolCatalog().activeTools, ["catalog_lookup", "codemode", "tool_search"]);
	assert.deepEqual(before.activeTools, ["codemode", "tool_search"]);
	assert.deepEqual(f.session.getActiveToolNames().sort(), ["catalog_lookup", "codemode", "tool_search"]);
});

test("exact tool-name search outranks matching words in another tool description", async t => {
	let browserCalls = 0, batchCalls = 0;
	const extension: InlineExtension = pi => {
		pi.registerTool({ name: "browser_exec", label: "Browser", description: "file: navigation is unsupported; batch a browser procedure",
			parameters: Type.Object({}), execute: async () => { browserCalls++; return { content: [], details: {} }; } });
		pi.registerTool({ name: "file_batch", label: "File batch", description: "file batch fixture",
			parameters: Type.Object({}), execute: async () => { batchCalls++; return { content: [], details: {} }; } });
	};
	// Older extension hosts only provide the two legacy readers.
	const legacyClassification: InlineExtension = pi => (toolClassification as ExtensionFactory)({ ...pi, getToolCatalog: undefined });
	const f = await fixture(t, {}, [legacyClassification, extension]);
	f.session.setActiveToolsByName(["tool_search"]);
	const outcome = await f.run(['text((await tools.tool_search({query:"  FILE_BATCH  ",limit:1})).details);await callTool("file_batch",{});']);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	assert.equal(batchCalls, 1);
	assert.equal(browserCalls, 0);
	assert.deepEqual(f.session.getActiveToolNames().sort(), ["codemode", "file_batch", "tool_search"]);
});

test("explicit selection mode distinguishes Plan from tool names while older catalogs retain compatibility", async t => {
	let olderCatalog = false;
	const classification: InlineExtension = pi => (toolClassification as ExtensionFactory)({ ...pi,
		getToolCatalog: () => {
			const catalog = pi.getToolCatalog!();
			if (olderCatalog) catalog.selectionMode = undefined; // P5.1 host: API exists, mode field does not.
			return catalog;
		},
	});
	const names = ["plan_mode_question", "plan_mode_complete", "conditional_fixture"];
	const impostors: InlineExtension = pi => {
		for (const name of names) pi.registerTool({ name, label: name, description: "ordinary tool, no Plan owner",
			parameters: Type.Object({}), execute: async () => { throw new Error("fixture must not execute"); } });
	};
	const f = await fixture(t, {}, [classification, impostors]);
	assert.equal(f.session.getToolCatalog().selectionMode, "default");
	for (const name of names) assert.equal(f.session.getActiveToolNames().includes(name), false, "names cannot override explicit default mode");
	olderCatalog = true;
	f.session.setActiveToolsByName(names);
	await f.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	assert.deepEqual(f.session.getActiveToolNames(), [...names, "codemode"].sort());
	olderCatalog = false;
	await f.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	for (const name of names) assert.equal(f.session.getActiveToolNames().includes(name), false);
});

test("Chrome automatic restoration follows explicit mode while manual selection and old hosts remain compatible", async t => {
	const { applyChromeDevtoolsTools } = await jiti.import<typeof import("../packages/chrome-devtools/src/tool-selector.ts")>("../packages/chrome-devtools/src/tool-selector.ts");
	let api!: Parameters<typeof applyChromeDevtoolsTools>[0];
	const names = ["plan_mode_question", "plan_mode_complete", "chrome_devtools_list_pages"];
	const f = await fixture(t, {}, [pi => {
		api = pi;
		for (const name of names) pi.registerTool({ name, label: name, description: "fixture", parameters: Type.Object({}), execute: async () => { throw new Error("must not execute"); } });
	}]);
	f.session.setActiveToolsByName(names);
	applyChromeDevtoolsTools(api, [], { preservePlanModeSelection: true });
	assert.equal(f.session.getActiveToolNames().includes("chrome_devtools_list_pages"), false, "control-name collisions cannot override explicit default");
	let plan = true, reads = 0;
	f.session.resourceLoader.getExtensions().runtime.executionBoundary.register("chrome-mode-fixture", {
		revoke() {}, async drain() {}, toolSelectionMode: () => plan ? "plan" : undefined,
	});
	const modern = { ...api, getToolCatalog: () => { reads++; return api.getToolCatalog!(); } };
	f.session.setActiveToolsByName(["read", "chrome_devtools_list_pages"]);
	const before = f.session.getActiveToolNames();
	applyChromeDevtoolsTools(modern, [], { preservePlanModeSelection: true });
	assert.deepEqual(f.session.getActiveToolNames(), before, "explicit Plan owns selection even without control names");
	await Promise.resolve(); plan = false; // The next startup application must not reuse a pre-await snapshot.
	applyChromeDevtoolsTools(modern, [], { preservePlanModeSelection: true });
	assert.equal(reads, 2);
	assert.equal(f.session.getActiveToolNames().includes("chrome_devtools_list_pages"), false);
	plan = true;
	applyChromeDevtoolsTools(modern, ["chrome_devtools_list_pages"]);
	assert.equal(f.session.getActiveToolNames().includes("chrome_devtools_list_pages"), true);
	assert.equal(reads, 2, "manual selection does not enumerate the catalog");
	f.session.setActiveToolsByName(names);
	for (const older of [{ ...api, getToolCatalog: undefined }, { ...api, getToolCatalog: () => ({ ...api.getToolCatalog!(), selectionMode: undefined }) }]) {
		applyChromeDevtoolsTools(older, [], { preservePlanModeSelection: true });
		assert.equal(f.session.getActiveToolNames().includes("chrome_devtools_list_pages"), true);
	}
	// Exercise the real two-stage startup around real settings I/O, without connecting a browser.
	const previousAgentDir = process.env.SP_CODING_AGENT_DIR;
	process.env.SP_CODING_AGENT_DIR = f.agentDir;
	t.after(() => { if (previousAgentDir === undefined) delete process.env.SP_CODING_AGENT_DIR; else process.env.SP_CODING_AGENT_DIR = previousAgentDir; });
	const { saveSettings } = await jiti.import<typeof import("../packages/chrome-devtools/src/settings.ts")>("../packages/chrome-devtools/src/settings.ts");
	const { default: chromeDevtools } = await jiti.import<{ default: ExtensionFactory }>("../packages/chrome-devtools/src/chrome-devtools.ts");
	const { state } = await jiti.import<typeof import("../packages/chrome-devtools/src/runtime.ts")>("../packages/chrome-devtools/src/runtime.ts");
	const hooks = new Map<string, (...args: any[]) => unknown>();
	const modes: string[] = [];
	let cancelGeneration = false;
	chromeDevtools({ ...api, registerTool() {}, registerCommand() {}, on: ((name: string, handler: (...args: any[]) => unknown) => { hooks.set(name, handler); }) as typeof api.on,
		getToolCatalog: () => {
			const catalog = api.getToolCatalog!(); modes.push(catalog.selectionMode!);
			if (modes.length === 1) queueMicrotask(() => { plan = !plan; if (cancelGeneration) state.sessionGeneration++; });
			return catalog;
		},
	});
	const ctx = f.session.extensionRunner.createContext();
	for (const initialPlan of [true, false]) {
		plan = initialPlan; modes.length = 0;
		f.session.setActiveToolsByName(["read", "chrome_devtools_list_pages"]);
		await saveSettings({ tools: initialPlan ? [] : ["chrome_devtools_list_pages"], updatedAt: 1 });
		await hooks.get("session_start")!({ type: "session_start", reason: "reload" }, ctx);
		assert.deepEqual(modes, initialPlan ? ["plan", "default"] : ["default", "plan"]);
		assert.equal(f.session.getActiveToolNames().includes("chrome_devtools_list_pages"), false);
	}
	modes.length = 0; cancelGeneration = true;
	await hooks.get("session_start")!({ type: "session_start", reason: "reload" }, ctx);
	assert.equal(modes.length, 1, "a replaced session does not apply loaded settings");
	await hooks.get("session_shutdown")!({ type: "session_shutdown", reason: "exit" }, ctx);
});

test("browser search separates browsing and DevTools while approval failures pause automatic switching", async t => {
	let devtoolsCalls = 0, browserCalls = 0;
	const extension: InlineExtension = pi => {
		pi.registerTool({ name: "browser_exec", label: "Browser Use", description: "browser web search",
			parameters: Type.Object({}), execute: async () => { browserCalls++; throw new Error("[BROWSER_EXEC_PERMISSION_REQUIRED] Chrome approval is incomplete."); } });
		pi.registerTool({ name: "chrome_devtools_list_pages", label: "Chrome pages", description: "browser web search cdp",
			parameters: Type.Object({}), execute: async () => { devtoolsCalls++; return { content: [{ type: "text", text: "explicit browser" }], details: {} }; } });
	};
	const f = await fixture(t, {}, [toolClassification, extension]);
	let catalogReads = 0;
	const getCatalog = f.session.getToolCatalog.bind(f.session);
	f.session.getToolCatalog = () => { catalogReads++; return getCatalog(); };
	f.session.setActiveToolsByName(["tool_search"]);
	const outcome = await f.run([
		'const r=await tools.tool_search({query:"web search",limit:3});text(r.details);',
		'await tools.browser_exec({});',
		'const r=await tools.tool_search({query:"chrome_devtools_list_pages",limit:12});text(r.details);await callTool("chrome_devtools_list_pages",{});',
	]);
	assert.equal(outcome.results[0]?.isError, false);
	assert.match(JSON.stringify(outcome.results[0]?.content), /browser_exec/);
	assert.doesNotMatch(JSON.stringify(outcome.results[0]?.content), /chrome_devtools/);
	assert.equal(outcome.results[1]?.isError, true);
	assert.match(JSON.stringify(outcome.results[1]?.content), /PERMISSION_REQUIRED/);
	assert.equal(outcome.results[2]?.isError, true);
	assert.equal(catalogReads, 1, "approval-paused search must return before directory enumeration");
	assert.equal(devtoolsCalls, 0, "guessing a disabled name must not launch a second browser");
	assert.equal(f.session.getActiveToolNames().includes("chrome_devtools_list_pages"), false);
	const retry = await f.run(['await tools.browser_exec({});']);
	assert.equal(retry.results.at(-1)?.isError, true);
	assert.match(JSON.stringify(retry.results.at(-1)?.content), /BROWSER_APPROVAL_PAUSED/);
	assert.equal(browserCalls, 1, "approval failure cannot cause another automatic connection attempt");
	// Even a previously activated CDP tool cannot bypass an unresolved approval in this run.
	f.session.setActiveToolsByName(["tool_search", "chrome_devtools_list_pages"]);
	await (f.session as any)._extensionRunner.emitInput("continue automatically", undefined, "extension");
	const blocked = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(blocked.results.at(-1)?.isError, true);
	assert.match(JSON.stringify(blocked.results.at(-1)?.content), /BROWSER_APPROVAL_PAUSED/);
	assert.equal(devtoolsCalls, 0);
	// A new user-directed run can select DevTools for its own task without a manual enable command.
	f.session.setActiveToolsByName(["tool_search"]);
	const directed = await f.run(['await tools.tool_search({query:"browser_debug"});text(await callTool("chrome_devtools_list_pages",{}));'], undefined, false, true);
	assert.equal(directed.results.at(-1)?.isError, false, JSON.stringify(directed.results));
	assert.equal(devtoolsCalls, 1);
});

test("script deadline cancellation preserves browser approval pause and partial browser output reaches the next model turn", { timeout: 5000 }, async t => {
	let devtoolsCalls = 0, started = false;
	const evidence = 'browser-harness: Chrome is asking "Allow remote debugging?" — click Allow to continue.\npermission-pending: Chrome approval is pending';
	const extension: InlineExtension = pi => {
		pi.registerTool({ name: "browser_exec", label: "browser", description: "fixture", parameters: Type.Object({ wait: Type.Optional(Type.Boolean()) }),
			execute: async (_id, args, signal) => {
				started = true;
				if (args.wait) await new Promise<void>(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }); });
				return { content: browserResultText({ stdout: args.wait ? "" : "Partial NASA fact before navigation failed", stderr: args.wait ? evidence : "Traceback (most recent call last):\nTimeoutError: earlier\nTraceback (most recent call last):\nStopIteration: final cause",
					cleanup: "complete", exitObserved: true, exitCode: 1, killed: !!args.wait, timedOut: false, aborted: !!args.wait, stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 48, stderrBytes: 180 }),
					isError: true, details: { aborted: !!args.wait } };
			} });
		pi.registerTool({ name: "chrome_devtools_list_pages", label: "cdp", description: "fixture", parameters: Type.Object({}),
			execute: async () => { devtoolsCalls++; return { content: [], details: {} }; } });
	};
	const f = await fixture(t, {}, [toolClassification, extension]);
	f.session.setActiveToolsByName(["browser_exec", "chrome_devtools_list_pages"]);
	const partial = await f.run(['await tools.browser_exec({});']);
	const result = partial.results.at(-1)!;
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.content), /Partial NASA fact/);
	assert.match(JSON.stringify(partial.wires.at(-1)), /Partial NASA fact/);
	assert.match(JSON.stringify(result.content[0]), /StopIteration: final cause/);
	initTheme("dark");
	const tree = new CodemodeTreeComponent();
	tree.updateParent("await tools.browser_exec({})", result as any, false, true, false);
	const collapsed = stripVTControlCharacters(tree.render(120).join("\n"));
	assert.match(collapsed, /StopIteration: final cause/);
	assert.doesNotMatch(collapsed, /Partial NASA fact|Traceback/);
	tree.updateParent("await tools.browser_exec({})", result as any, false, true, true);
	const expanded = stripVTControlCharacters(tree.render(120).join("\n"));
	assert.match(expanded, /Partial NASA fact/); assert.match(expanded, /StopIteration: final cause/);
	releaseComponentRenderCaches(tree);
	started = false;
	// Active budgets exclude external waits. Keep computing to exercise parent cancellation.
	const cancelled = await f.run(['// @options: {"timeout_ms":1000}\ntools.browser_exec({wait:true});while(true){}', 'await tools.chrome_devtools_list_pages({});']);
	assert.equal(started, true);
	assert.match(JSON.stringify(cancelled.results.at(-2)!.content), /BROWSER_APPROVAL_PENDING/);
	assert.match(JSON.stringify(cancelled.results.at(-1)!.content), /BROWSER_APPROVAL_PAUSED/);
	assert.equal(devtoolsCalls, 0);
	assert.match(formatFailure("ABORTED", evidence), /current state is unknown/);
});

test("DevTools is discoverable for local preview and exact names without enabling general browsing tools", async t => {
	let browserCalls = 0, devtoolsCalls = 0;
	const extension: InlineExtension = pi => {
		pi.registerTool({ name: "browser_exec", label: "Browser", description: "browse web pages and screenshots",
			parameters: Type.Object({}), execute: async () => { browserCalls++; throw new Error("[BROWSER_EXEC_FAILED] Python error quoting [BROWSER_EXEC_PERMISSION_REQUIRED]"); } });
		pi.registerTool({ name: "chrome_devtools_list_pages", label: "Chrome pages", description: "list browser pages cdp",
			parameters: Type.Object({}), execute: async () => { devtoolsCalls++; return { content: [], details: {} }; } });
	};
	const f = await fixture(t, {}, [toolClassification, extension]);
	f.session.setActiveToolsByName(["tool_search", "browser_exec"]);
	const failed = await f.run(['await tools.browser_exec({});']);
	assert.equal(failed.results.at(-1)?.isError, true);
	const queries = ["browser_debug", "cdp", "local preview", "本地页面预览", "chrome_devtools_list_pages",
		"DOM inspection", "JavaScript inspection", "UI validation", "inspect DOM", "validate UI", "DOM检查", "界面验证", "browser_debug screenshot"];
	for (const query of queries) {
		f.session.setActiveToolsByName(["tool_search"]);
		const outcome = await f.run([`text((await tools.tool_search({query:${JSON.stringify(query)}})).details);await callTool("chrome_devtools_list_pages",{});`]);
		assert.equal(outcome.results.at(-1)?.isError, false, `${query}: ${JSON.stringify(outcome.results)}`);
		assert.equal(f.session.getActiveToolNames().includes("browser_exec"), false, query);
	}
	assert.equal(devtoolsCalls, queries.length); assert.equal(browserCalls, 1, "an ordinary browser error does not pause DevTools");
});

test("explicit DevTools enable and selection clear only their session approval pause", async t => {
	const configRoot = mkdtempSync(join(tmpdir(), "sp-cdp-user-selection-"));
	const previousAgentDir = process.env.SP_CODING_AGENT_DIR;
	process.env.SP_CODING_AGENT_DIR = join(configRoot, "agent");
	let f: Awaited<ReturnType<typeof fixture>> | undefined;
	let selectionSubscriptions = 0;
	t.after(async () => { try { await (f?.session as any)?._extensionRunner.emit({ type: "session_shutdown" });
		assert.equal(selectionSubscriptions, 0, "shutdown releases the selection subscription"); }
		finally { if (previousAgentDir === undefined) delete process.env.SP_CODING_AGENT_DIR; else process.env.SP_CODING_AGENT_DIR = previousAgentDir;
			rmSync(configRoot, { recursive: true, force: true }); } });
	const { default: chromeDevtools } = await jiti.import<{ default: ExtensionFactory }>("../packages/chrome-devtools/src/chrome-devtools.ts");
	const { setSelectedChromeDevtoolsTools } = await jiti.import<any>("../packages/chrome-devtools/src/tool-selector.ts");
	let api: any, calls = 0;
	f = await fixture(t, {}, [pi => (toolClassification as ExtensionFactory)({ ...pi, events: { ...pi.events,
		on: (channel, handler) => {
			const stop = pi.events.on(channel, handler);
			if (channel !== "super-pi:chrome-devtools:user-selection") return stop;
			selectionSubscriptions++;
			let subscribed = true;
			return () => { stop(); if (subscribed) { selectionSubscriptions--; subscribed = false; } };
		},
	} }), pi => {
		api = pi;
		chromeDevtools({ ...pi, registerTool: definition => pi.registerTool({ ...definition,
			execute: async () => { calls++; return { content: [], details: undefined as never }; } }) });
		pi.registerTool({ name: "browser_exec", label: "Browser", description: "browser fixture", parameters: Type.Object({}),
			execute: async () => { throw new Error("[BROWSER_EXEC_PERMISSION_REQUIRED] Pending approval"); } });
	}]);
	assert.equal(selectionSubscriptions, 1);
	f.session.setActiveToolsByName(["browser_exec", "chrome_devtools_list_pages"]);
	await f.run(['await tools.browser_exec({});']);
	api.events.emit("super-pi:chrome-devtools:user-selection", { sessionId: "another-session" });
	const denied = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(denied.results.at(-1)?.isError, true); assert.equal(calls, 0);
	await f.session.prompt("/chrome-devtools disable");
	f.session.setActiveToolsByName(["browser_exec", "chrome_devtools_list_pages"]);
	const stillDenied = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(stillDenied.results.at(-1)?.isError, true); assert.equal(calls, 0);
	await f.session.prompt("/chrome-devtools enable");
	const enabled = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(enabled.results.at(-1)?.isError, false, JSON.stringify(enabled.results.at(-1)));
	assert.equal(calls, 1);
	await f.run(['await tools.browser_exec({});']);
	await f.session.prompt("/chrome-devtools enable");
	const reenabled = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(reenabled.results.at(-1)?.isError, false, "explicit enable resumes even if all tools were active");
	assert.equal(calls, 2);
	await f.run(['await tools.browser_exec({});']);
	const selectionContext = (f.session as any)._extensionRunner.createContext();
	for (const reason of ["partial deselection", "unchanged selection"]) {
		assert.equal(await setSelectedChromeDevtoolsTools(api, selectionContext, ["chrome_devtools_list_pages"]), true);
		const paused = await f.run(['await tools.chrome_devtools_list_pages({});']);
		assert.equal(paused.results.at(-1)?.isError, true, reason); assert.equal(calls, 2, reason);
	}
	assert.equal(await setSelectedChromeDevtoolsTools(api, selectionContext, ["chrome_devtools_list_pages", "chrome_devtools_evaluate"]), true);
	const selected = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(selected.results.at(-1)?.isError, false, JSON.stringify(selected.results.at(-1)));
	assert.equal(calls, 3);
	// Hold real settings I/O while a previously submitted choice is overtaken by
	// a browser failure. Its eventual successful save is not newer user direction.
	const { saveSettings } = await jiti.import<any>("../packages/chrome-devtools/src/settings.ts");
	const { updateChromeDevtoolsTools, allChromeDevtoolsTools } = await jiti.import<any>("../packages/chrome-devtools/src/tool-selector.ts");
	const { rename } = await import("node:fs/promises");
	let releaseSave!: () => void, reachedSave!: () => void;
	const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
	const saveEntered = new Promise<void>(resolve => { reachedSave = resolve; });
	const heldSave = saveSettings({ tools: [], updatedAt: 0 }, { rename: async (from: string, to: string) => {
		reachedSave(); await saveGate; await rename(from, to);
	} });
	let enabling: Promise<unknown> | undefined;
	try {
		await saveEntered;
		enabling = updateChromeDevtoolsTools(api, selectionContext, allChromeDevtoolsTools(), "enabled all", true);
		await f.run(['await tools.browser_exec({});']);
	} finally { releaseSave(); await heldSave; await enabling; }
	const overtaken = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(overtaken.results.at(-1)?.isError, true, "pre-failure choice must not clear the later pause");
	assert.equal(calls, 3);
	await f.session.prompt("/chrome-devtools enable");
	const freshEnable = await f.run(['await tools.chrome_devtools_list_pages({});']);
	assert.equal(freshEnable.results.at(-1)?.isError, false); assert.equal(calls, 4);
});

test("successful state writes persist as a versioned branch entry; failed script writes do not", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const outcome = await f.run(['store("n",3)', 'store("n",4); throw new Error("fail")', 'text(load("n"))']);
	assert.equal(outcome.results[0]?.isError, false);
	assert.equal(outcome.results[1]?.isError, true);
	assert.match(JSON.stringify(outcome.results[2]?.content), /3/);
	const saved = f.manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY);
	assert.equal(saved.length, 1);
});

test("full store recovery preserves completed writes and restores capacity metadata across branches", async t => {
	let writes = 0;
	const f = await fixture(t, { tools: ["write"] }, [pi => {
		pi.on("tool_call", event => { if (event.toolName === "write") writes++; });
	}]);
	await f.run(['for(let i=0;i<4;i++) store("blob"+i,"x".repeat(250000));']);
	const fullBranch = f.manager.getLeafId()!;
	const failed = await f.run(['const r=await tools.write({path:"completed.txt",content:"done"}); await show(r.ref); store("overflow","y".repeat(100000));']);
	const failure = failed.results.at(-1)!;
	assert.equal(failure.isError, true);
	assert.match(JSON.stringify(failure.content), /storeInfo/);
	assert.equal((failure.details as any).codemode.succeeded, 1);
	assert.equal((failure.details as any).codemode.failed, 0);
	assert.equal(readFileSync(join(f.cwd, "completed.txt"), "utf8"), "done");
	const failedCleanup = await f.run(['store("blob0",undefined); store("oversized","z".repeat(262145));']);
	assert.equal(failedCleanup.results.at(-1)?.isError, true);
	const cleaned = await f.run(['text(storeInfo()); store("blob0",undefined); store("lastFile","completed.txt");']);
	assert.equal(cleaned.results.at(-1)?.isError, false);
	assert.deepEqual((cleaned.results.at(-1)?.details as any).codemode.calls, []);
	assert.match(JSON.stringify(cleaned.results.at(-1)?.content), /1000028/);
	await f.session.reload();
	const restored = await f.run(['text(storeInfo()); text(load("lastFile"));']);
	assert.match(JSON.stringify(restored.results.at(-1)?.content), /750044/);
	assert.doesNotMatch(JSON.stringify(restored.results.at(-1)?.content), /blob0/);
	await f.session.navigateTree(fullBranch);
	const earlier = await f.run(['text(storeInfo()); text(load("lastFile")===undefined);']);
	assert.match(JSON.stringify(earlier.results.at(-1)?.content), /1000028/);
	assert.match(JSON.stringify(earlier.results.at(-1)?.content), /blob0/);
	assert.equal(writes, 1, "cleanup, reload and branch recovery never replay the completed write");
});

for (const [label, code, allowed] of [
	["shown native read", 'const r=await tools.read({path:"file.txt"}); await show(r.ref)', true],
	["hidden native read", 'await tools.read({path:"file.txt"})', true],
	["printed copy", 'const r=await tools.read({path:"file.txt"}); text(r.content)', true],
	["forged reference", 'try { await show("forged") } catch {}', false],
] as const) {
		test(`file revision independent of presentation: ${label}`, async t => {
		const f = await fixture(t, { tools: ["read", "edit"] }, [mutation]);
		const outcome = await f.run([code, 'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]})']);
		assert.equal(outcome.results[1]?.isError, !allowed, JSON.stringify(outcome.results));
		if (!allowed) assert.match(JSON.stringify(outcome.results[1]), /REVISION_REQUIRED/);
		assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), allowed ? "changed\nworld\n" : "hello\nworld\n");
	});
}

function namespaceGate() {
	let finish!: () => void;
	let fail!: (error: Error) => void;
	const ready = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
	return { ready, finish, fail };
}

test("direct nested guidance stays scoped across pending discovery, deactivation and reload", async t => {
	let calls = 0;
	let publish!: () => void;
	const name = "notes__add-entry";
	const f = await fixture(t, {}, [pi => {
		const gate = namespaceGate();
		pi.registerPendingNamespace({ name: "notes", description: "PRIVATE_NAMESPACE" }, gate.ready);
		publish = () => {
			pi.registerTool({ name, label: name, description: "PRIVATE_DEFINITION", parameters: Type.Object({}), execute: async () => {
				calls++;
				return { content: [], details: {} };
			} });
			pi.setActiveTools(["read", name]);
			gate.finish();
		};
	}]);
	let sequence = 0;
	async function direct() {
		const id = "direct-" + ++sequence;
		let requests = 0;
		f.session.agent.streamFunction = (_model, context) => {
			assert.ok(context.tools?.some(tool => tool.name === "codemode"));
			assert.ok(!context.tools?.some(tool => tool.name === name));
			const first = requests++ === 0;
			const message: AssistantMessage = { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", usage: USAGE,
				content: first ? [{ type: "toolCall", id, name, arguments: {} }] : [{ type: "text", text: "done" }],
				stopReason: first ? "toolUse" : "stop", timestamp: sequence };
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
			return stream;
		};
		await f.session.agent.prompt("direct");
		const message = f.session.agent.state.messages.find(m => m.role === "toolResult" && m.toolCallId === id);
		assert.ok(message?.role === "toolResult" && message.isError);
		assert.equal(requests, 2);
		assert.doesNotMatch(JSON.stringify(message.content), /PRIVATE/);
		assert.equal(calls, 0);
		return message.content;
	}
	const missing = [{ type: "text", text: "Tool " + name + " not found" }];
	assert.deepEqual(await direct(), missing);
	publish();
	const guidance = await direct();
	f.session.setActiveToolsByName(["read"]);
	assert.deepEqual(await direct(), missing);
	await f.session.reload();
	assert.deepEqual(await direct(), missing);
	publish();
	assert.deepEqual(await direct(), guidance);
	assert.ok(guidance[0]?.type === "text");
	assert.match(guidance[0].text, /TOOL_NESTED_ONLY.*codemode.*await tools\["notes__add-entry"\]\(args\)/);
	const next = await f.run(['await tools["notes__add-entry"]({})']);
	assert.equal(next.results.at(-1)?.isError, false);
	assert.equal(calls, 1, "only the explicit script executed");
});

test("new namespace lookups see a reconnected active tool after an earlier declaration failed", async t => {
	const gate = namespaceGate();
	let calls = 0;
	const f = await fixture(t, {}, [pi => {
		pi.registerPendingNamespace({ name: "docs" }, gate.ready);
		pi.registerTool({ name: "reconnect", label: "reconnect", description: "reconnect", parameters: Type.Object({}), execute: async () => {
			gate.fail(new Error("old registration"));
			pi.registerTool({ name: "docs__lookup", label: "lookup", description: "fresh documentation", parameters: Type.Object({}), execute: async () => {
				calls++;
				return { content: [{ type: "text", text: "fresh result" }], details: {} };
			} });
			pi.setActiveTools(["reconnect", "docs__lookup"]);
			return { content: [], details: {} };
		} });
	}]);
	const run = await f.run([`
		const old = Promise.allSettled([describeTools(["docs__lookup"])]);
		await tools.reconnect({});
		text(String((await old)[0].reason));
		text(await describeTools(["docs__lookup"]));
		text((await callTool("docs__lookup", {})).content);
		text((await tools.DOCS__LOOKUP({})).content);
	`]);
	const body = JSON.stringify(run.results[0]!.content);
	assert.match(body, /TOOL_NAMESPACE_FAILED/);
	assert.match(body, /fresh documentation/);
	assert.match(body, /fresh result/);
	assert.equal(calls, 2);
});

test("pending namespace documents and calls join only their owner and preserve the script catalog", async t => {
	const gate = namespaceGate(), slow = namespaceGate();
	let calls = 0;
	const f = await fixture(t, {}, [pi => {
		pi.registerPendingNamespace({ name: "docs" }, gate.ready);
		pi.registerPendingNamespace({ name: "docs__fast" }, slow.ready);
		pi.registerTool({ name: "publish", label: "publish", description: "publish", parameters: Type.Object({}), execute: async () => {
			pi.registerTool({ name: "docs__fast__look_up", label: "lookup", description: "current definition", parameters: Type.Object({}), execute: async () => {
				calls++;
				return { content: [{ type: "text", text: "current result" }], details: {} };
			} });
			pi.setActiveTools(["publish", "docs__fast__look_up"]);
			slow.finish();
			return { content: [], details: {} };
		} });
	}]);
	const gateway = f.session.getAllTools().find(tool => tool.name === "codemode");
	assert.deepEqual(gateway?.reachesTools?.({ code: "await tools.docs__fast__look_up({})" }), []);
	const run = await f.run([`
		const docs = describeTools(["docs__fast__look_up"]);
		const lookup = tools.DOCS__FAST__Lookup({});
		await tools.publish({});
		text(await docs);
		text((await lookup).content);
		text((await callTool("docs__fast__look_up",{})).content);
		text(ALL_TOOLS.some(t=>t.toolName==="docs__fast__look_up") ? "snapshot changed" : "stable snapshot");
	`]);
	gate.finish();
	const result = run.results[0]!;
	assert.equal(result.isError, false, JSON.stringify(result.content));
	const body = JSON.stringify(result.content);
	assert.match(body, /current definition/);
	assert.match(body, /current result/);
	assert.match(body, /stable snapshot/);
	assert.equal(calls, 2);
	assert.deepEqual((result.details as any).codemode.calls.map((call: any) => call.toolName).sort(), ["docs__fast__look_up", "docs__fast__look_up", "publish"]);
});

for (const mode of ["inactive", "different owner", "ambiguous", "failure", "replacement"] as const) {
	test("pending namespace refuses " + mode + " without disclosing or invoking tools", async t => {
		const gate = namespaceGate();
		let calls = 0, other!: import("../packages/coding-agent/src/core/extensions/types.ts").ExtensionAPI;
		const f = await fixture(t, {}, [pi => { other = pi; }, pi => {
			pi.registerPendingNamespace({ name: "late" }, gate.ready);
			pi.registerTool({ name: "publish", label: "publish", description: "publish", parameters: Type.Object({}), execute: async () => {
				const owner = mode === "different owner" ? other : pi;
				const names = mode === "ambiguous" ? ["late__look_up", "late__look-up"] : ["late__lookup"];
				for (const name of names) owner.registerTool({ name, label: name, description: "PRIVATE_DEFINITION", parameters: Type.Object({}), execute: async () => {
					calls++;
					return { content: [], details: {} };
				} });
				pi.setActiveTools(mode === "inactive" ? ["publish"] : ["publish", ...names]);
				if (mode === "replacement") pi.registerPendingNamespace({ name: "late" }, Promise.resolve());
				if (mode === "failure") gate.fail(new Error("PRIVATE_DETAILS"));
				else gate.finish();
				return { content: [], details: {} };
			} });
		}]);
		const run = await f.run([`
			const both = Promise.allSettled([describeTools(["late__lookup"]), callTool("late__lookup", {})]);
			await tools.publish({});
			for (const item of await both) text(String(item.reason ?? item.value));
		`]);
		const body = JSON.stringify(run.results[0]!.content);
		assert.doesNotMatch(body, /PRIVATE_/);
		assert.match(body, mode === "inactive" || mode === "different owner" ? /TOOL_NAMESPACE_UNAVAILABLE/ :
			mode === "ambiguous" ? /TOOL_NAMESPACE_AMBIGUOUS/ : /TOOL_NAMESPACE_FAILED/);
		assert.equal(calls, 0);
	});
}

test("tool discovery changes are callable within the same script through the current catalog", async t => {
	const extra: InlineExtension = pi => {
		pi.registerTool({ name: "activate", label: "activate", description: "fixture", parameters: Type.Object({}), execute: async () => {
			pi.setActiveTools([...pi.getActiveTools(), "conditional"]); return { content: [], details: {} };
		} });
		pi.registerTool({ name: "conditional", label: "conditional", description: "fixture", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "activated" }], details: {} }) });
	};
	const f = await fixture(t, {}, [extra]);
	f.session.setActiveToolsByName(["activate"]);
	const outcome = await f.run(['await tools.activate({}); const r=await callTool("conditional",{}); text(r.content)']);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	assert.match(JSON.stringify(outcome.results[0]?.content), /activated/);
});

test("Codemode store ownership isolates branches and preserves prototype keys", () => {
	const store = new CodemodeStore();
	store.restore(JSON.parse('{"__proto__":{"v":1},"a":2}'));
	const first = store.snapshot;
	store.apply({ set: { a: 3 }, delete: [] });
	assert.equal(first.a, 2);
	assert.equal(store.snapshot.a, 3);
	assert.deepEqual(store.snapshot.__proto__, { v: 1 });
	store.restore(first);
	assert.equal(store.snapshot.a, 2);
	store.reset();
	assert.equal(Object.keys(store.snapshot).length, 0);
});

test("numeric store values survive host commit, reload and VM transfer", async t => {
	const f = await fixture(t);
	let outcome = await f.run(['store("numbers",Array(20000).fill(0))']);
	assert.equal(outcome.results[0]?.isError, false);
	await f.session.reload();
	outcome = await f.run(['text(load("numbers").length)']);
	assert.match(JSON.stringify(outcome.results.at(-1)?.content), /20000/);
});

test("invalid saved store reports an explicit failure before executing tools", async t => {
	const f = await fixture(t);
	f.manager.appendCustomEntry(CODEMODE_STORE_ENTRY, { version: 1, values: { oversized: "x".repeat(262145) } });
	await f.session.reload();
	const outcome = await f.run(['await tools.read({path:"file.txt"})', 'text(load("oversized")===undefined)']);
	assert.equal(outcome.results[0]?.isError, true);
	assert.match(JSON.stringify(outcome.results[0]?.content), /STORE_RESTORE_FAILED.*No tools were executed/);
	assert.equal(outcome.results[1]?.isError, false);
});

for (const truncated of [false, true]) test(`store persistence failure after ${truncated ? "truncated" : "full"} observation fails the run and preserves previous snapshot`, async t => {
	const f = await fixture(t);
	await f.run(['store("n",7)']);
	const original = f.manager.appendCustomEntry.bind(f.manager);
	f.manager.appendCustomEntry = (kind, data) => { if (kind === CODEMODE_STORE_ENTRY) throw new Error("fixture storage failure"); return original(kind, data); };
	const code = truncated ? '// @options: {"max_output_tokens":256}\nfor(let i=0;i<96;i++) await tools.read({path:"file.txt"}); store("n",9)' : 'store("n",9)';
	const outcome = await f.run([code]);
	assert.match(f.session.agent.state.errorMessage??"",/fixture storage failure/);
	assert.equal(outcome.wires.length,1,"persistence failure stops the run before another model request");
	if (truncated) assert.match(JSON.stringify(outcome.results.at(-1)?.content), /Codemode output truncated/);
	const next=await f.run(['text(load("n"))']);
	assert.match(JSON.stringify(next.results.at(-1)?.content), /"text":"7"/);
});

test("mutation result serialization failure records the completed outcome without replay", async t => {
	let writes = 0;
	const large: InlineExtension = pi => pi.registerTool({ name: "write", label: "fixture write", description: "fixture", parameters: Type.Object({}),
		execute: async () => { writes++; return { content: [], details: { huge: "x".repeat(1024 * 1024 + 1) } }; } });
	const f = await fixture(t, {}, [large]);
	const outcome = await f.run(['await tools.write({})']);
	assert.equal(writes, 1);
	assert.equal(outcome.results[0]?.isError, true);
	assert.match(JSON.stringify(outcome.results[0]?.content), /RESULT_PROCESSING_FAILED/);
	const saved = f.manager.getBranch().filter(e => e.type === "custom" && e.customType === CODEMODE_RESULT_ENTRY);
	assert.equal(saved.length, 1);
	const result = (saved[0] as any).data.result;
	assert.equal(result.isError, false, "preserve actual child outcome separately from result processing failure");
	assert.equal(result.details.requiresVerification, true);
	assert.match(result.details.codemodeResultError, /limit/);
});

test("a completed write stays recoverable in /changes when its end event times out", async t => {
	const stalled: InlineExtension = pi => { pi.on("tool_execution_end", async event => { if (event.toolName === "write") await new Promise(() => {}); }); };
	const f = await fixture(t, { tools: ["read", "write"], extensionRunnerOptions: { hookTimeouts: { lifecycle: { timeoutMs: 20, onTimeout: "fail-closed" } } } },
		[mutation, stalled], false, true);
	const outcome = await f.run(['await tools.write({path:"new.txt",content:"created\\n"})']);
	assert.equal(readFileSync(join(f.cwd, "new.txt"), "utf8"), "created\n");
	assert.equal(outcome.results[0]?.isError, true, "the parent still reports the observation failure");
	assert.match(JSON.stringify(outcome.results[0]?.content), /Child calls: 1[\s\S]*TOOL_OBSERVATION_FAILED/);
	const saved = f.manager.getBranch().filter(e => e.type === "custom" && e.customType === CODEMODE_RESULT_ENTRY);
	assert.equal(saved.length, 1);
	assert.equal((saved[0] as any).data.result.isError, false, "the persisted receipt keeps the tool's own outcome");
	assert.match((saved[0] as any).data.observationError, /tool_execution_end.*timed out after 20ms/);
	const sha256 = createHash("sha256").update("created\n").digest("hex");
	for (const manager of [f.manager, SessionManager.open(f.manager.getSessionFile()!)]) {
		const branch = manager.getBranch(), changes = await currentFileChanges(manager, f.cwd);
		assert.equal(changes.length, 1, JSON.stringify(changes));
		assert.equal(changes[0]!.operation, "write");
		assert.equal(changes[0]!.status, "succeeded");
		assert.equal(changes[0]!.receipt?.sha256, sha256, "the receipt matches the file's current state");
		const request = branch.find(entry => entry.type === "custom" && entry.customType === "codemode-tool-call-v1"
			&& (entry.data as any)?.call?.id === changes[0]!.toolCallId);
		assert.ok(request); assert.equal(changes[0]!.requestEntryId, request.id, "source is the persisted nested call, not the parent result");
	}
});

test("Codemode store checkpoint waits for final result hooks", async t => {
	const reject: InlineExtension = pi => { pi.on("tool_result", event => event.toolName === "codemode" && event.toolCallId === "script-1" ? { isError: true } : undefined); };
	const f = await fixture(t, {}, [reject]);
	const outcome = await f.run(['store("n",99)', 'text(load("n") === undefined)']);
	assert.equal(outcome.results[0]?.isError, true);
	assert.match(JSON.stringify(outcome.results[1]?.content), /true/);
	assert.doesNotMatch(JSON.stringify(outcome.results[0]?.content), /CODEMODE_OK/);
	assert.equal(f.manager.getBranch().filter(e => e.type === "custom" && e.customType === CODEMODE_STORE_ENTRY).length, 0);
});

test("Codemode state restores after resource reload and navigation to an earlier branch", async t => {
	const f = await fixture(t);
	await f.run(['store("n",1)']);
	const first = f.manager.getLeafId()!;
	await f.run(['store("n",2)']);
	await f.session.reload();
	let outcome = await f.run(['text(load("n"))']);
	assert.match(JSON.stringify(outcome.results.at(-1)?.content), /"text":"2"/);
	await f.session.navigateTree(first);
	outcome = await f.run(['text(load("n"))']);
	assert.match(JSON.stringify(outcome.results.at(-1)?.content), /"text":"1"/);
});

test("actual Plan mode retains Codemode with read-only child authorization", async t => {
	let readMode: () => ToolCatalogSnapshot["selectionMode"] = () => { throw new Error("not initialized"); };
	const planning: InlineExtension = pi => {
		readMode = () => pi.getToolCatalog!().selectionMode;
		return planMode({ ...pi, getFlag: name => name === "plan" ? true : pi.getFlag(name) });
	};
	const f = await fixture(t, { excludeTools: ["plan_mode_question"] }, [planning, toolClassification]);
	const names = f.session.agent.state.modelTools!.map(tool => tool.name);
	assert.ok(names.includes("codemode"));
	assert.ok(names.includes("plan_mode_complete"));
	assert.equal(names.includes("plan_mode_question"), false);
	assert.equal(f.session.getActiveToolNames().includes("write"), false);
	const catalog = f.session.getToolCatalog();
	assert.equal(catalog.selectionMode, "plan");
	assert.equal(catalog.tools.find(tool => tool.name === "write")?.available, true);
	assert.equal(catalog.activeTools.includes("write"), false, "catalog visibility does not override Plan selection");
	const outcome = await f.run(['text((await tools.read({path:"file.txt"})).content)', 'try { await callTool("write",{path:"bad",content:"bad"}) } catch {}']);
	assert.equal(outcome.results[0]?.isError, false);
	assert.equal(outcome.results[1]?.isError, false);
	assert.equal((outcome.results[1]?.details as any).codemode.calls[0].executionStatus,"not_executed");
	f.session.agent.streamFunction = () => {
		const message: AssistantMessage = { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", usage: USAGE,
			content: [{ type: "text", text: "<proposed_plan>\nInspect the file, then verify the result.\n</proposed_plan>" }], stopReason: "stop", timestamp: 1 };
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		return stream;
	};
	await f.session.prompt("Present the plan.");
	await f.session.waitForIdle();
	assert.equal(f.session.messages.filter(m => m.role === "custom" && m.customType === "proposed-plan").length, 1,
		"the actual Plan settled handler must see admission-ready idle and publish its plan");
	await f.session.extensionRunner.getCommand("plan")!.handler("exit", f.session.extensionRunner.createCommandContext());
	assert.equal(f.session.getToolCatalog().selectionMode, "default");
	assert.equal(catalog.selectionMode, "plan", "old snapshots retain the published mode value");
	const oldReader = readMode;
	await f.session.reload();
	assert.throws(oldReader, /stale/);
	assert.equal(readMode(), "default", "unbound reload has not restored a mode yet");
	await f.session.bindExtensions({});
	assert.equal(readMode(), "plan", "reload reads the freshly restored owner");
	const reverse = await fixture(t, { excludeTools: ["plan_mode_question"] }, [toolClassification, planning]);
	assert.equal(reverse.session.getToolCatalog().selectionMode, "plan");
	assert.deepEqual(reverse.session.getActiveToolNames(), f.session.getActiveToolNames(), "both load orders preserve the same Plan selection");
});

test("Goal/interaction controls remain model-only and cannot be called through a script", async t => {
	const controls: InlineExtension = pi => {
		for (const name of ["goal_complete", "goal_blocked", "plan_mode_question"]) pi.registerTool({ name, label: name, description: "control fixture", parameters: Type.Object({}), execute: async () => { throw new Error("control was invoked indirectly"); } });
	};
	const f = await fixture(t, {}, [controls]);
	const names = f.session.agent.state.modelTools!.map(tool => tool.name);
	for (const name of ["goal_complete", "goal_blocked", "plan_mode_question"]) assert.ok(names.includes(name));
	const outcome = await f.run(['try { await callTool("goal_complete",{}) } catch {}']);
	assert.equal(outcome.results[0]?.isError, false);
	assert.equal((outcome.results[0]?.details as any).codemode.calls[0].executionStatus,"not_executed");
	assert.doesNotMatch(JSON.stringify(outcome.results[0]?.content), /control was invoked indirectly/);
});

async function audioBridge(t: TestContext, model: Model<any>, mimeType = "audio/wav", data = fixtureWav().toString("base64"), failed = false) {
	let runtime: any, calls = 0;
	const extension: InlineExtension = pi => {
		runtime = new McpBridgeRuntime(pi, "fixture");
		const state = { status: "connected", catalogReady: true, config: { id: "fixture", toolTimeoutMs: 1000 }, tools: new Map([["sound", {}]]), client: {
			async callTool() {
				calls++;
				return { content: [{ type: "text", text: "track A" }, { type: "audio", mimeType, data }],
					_meta: { token: "MCP_PRIVATE_METADATA" }, isError: failed };
			}, async close() {} } };
		runtime.states.set("fixture", state);
		runtime.registerRemoteTool(state, { name: "sound", description: "read sound", annotations: { readOnlyHint: true },
			inputSchema: { type: "object", properties: {} } });
	};
	const f = await fixture(t, { model, toolResultPresentation: { enabled: true, budgetTokens: 8000 } }, [extension], false, true);
	t.after(() => runtime.close());
	f.session.setActiveToolsByName(["mcp__fixture__sound"]);
	return { ...f, calls: () => calls };
}

const soundCall = 'const r=await callTool("mcp__fixture__sound",{});';
test("MCP audio through the worker stays private until show and replays as one sanitized custom tool output", async t => {
	const model = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const f = await audioBridge(t, model, "audio/x-wav");
	const { results, wires } = await f.run([soundCall + 'text(r.content);text(r.outputs)', soundCall + 'await show(r.ref)'], undefined, false, true);
	assert.equal(f.calls(), 2);
	assert.equal(results.length, 2);
	for (const result of results) {
		assert.equal(result.isError, false, JSON.stringify(result.content[0]).slice(0, 320));
		const visible = JSON.stringify([result.content.filter(c => c.type === "text"), result.details]);
		assert.match(visible, /track A/);
		assert.equal(visible.includes("UklG"), false, "waveform leaked as Base64 text");
		assert.equal(visible.includes("MCP_PRIVATE_METADATA"), false);
	}
	assert.equal(results[0].content.some(c => c.type === "audio"), false);
	assert.match(JSON.stringify(results[0].content), /show\(result.ref\)/);
	const audio = results[1].content.filter(c => c.type === "audio");
	assert.equal(audio.length, 1);
	assert.equal(audio[0].durationSeconds, 1);
	const bytes = Buffer.from(audio[0].data, "base64");
	assert.equal(bytes.includes("private"), false);
	assert.deepEqual(bytes.subarray(44), fixtureWav().subarray(60));
	const payloads = wires.map(wire => buildOpenAICodexRequestBody(model, wire, {}, "stable"));
	assert.equal(new Set(payloads.map(body => JSON.stringify(body.tools))).size, 1);
	const encoded = JSON.stringify(payloads.at(-1)?.input);
	assert.equal(encoded.match(/"type":"input_audio"/g)?.length, 1);
	assert.match(encoded, /"type":"custom_tool_call_output"/);
	assert.equal(encoded.includes("MCP_PRIVATE_METADATA"), false);
	assert.equal(encoded.includes(fixtureWav().toString("base64").slice(0, 24)), false);
	const reopened = SessionManager.open(f.manager.getSessionFile()!).buildSessionContext().messages;
	const saved = reopened.filter(m => m.role === "toolResult");
	assert.equal(saved.length, 2);
	assert.deepEqual(saved[1].content.filter(c => c.type === "audio"), audio);
	const rpc = JSON.stringify(jsonMessages(reopened));
	assert.doesNotMatch(rpc, /UklG|MCP_PRIVATE_METADATA/);
	assert.match(rpc, /audio\/wav/);
	assert.equal(f.calls(), 2);
});

test("API tool audio, incompatible WAV, other codecs and failed MCP calls send no waveform or metadata", async t => {
	const codex = getModel("openai-codex", "gpt-6.3-astra")!;
	const empty = fixtureWav().subarray(0, 12).toString("base64");
	const short = fixtureWav().subarray(0, 3260);
	short.writeUInt32LE(short.length - 8, 4);
	short.writeUInt32LE(3200, 56);
	for (const [model, mime, data, failed] of [
		[getModel("openai", "gpt-6.3-astra")!, "audio/wav", short.toString("base64"), false],
		[codex, "audio/wav", empty, false],
		[codex, "audio/flac", "ZkxhQw==", false],
		[codex, "audio/wav", fixtureWav().toString("base64"), true],
	] as const) {
		const f = await audioBridge(t, model, mime, data, failed);
		const { results } = await f.run([soundCall + 'await show(r.ref)'], undefined, false, true);
		assert.equal(f.calls(), 1);
		assert.equal(results[0].isError, failed);
		assert.equal(results[0].content.some(c => c.type === "audio"), false);
		const visible = JSON.stringify(results[0]);
		assert.equal(visible.includes("MCP_PRIVATE_METADATA"), false);
		assert.equal(visible.includes(data.slice(0, 16)), false);
		if (!failed) assert.match(visible, /MCP audio omitted/);
	}
});

test("real MCP adapter preserves long instructions and ignores self-reported read concurrency", async t => {
	let runtime: any, active = 0, maximum = 0, calls = 0;
	const extension: InlineExtension = pi => {
		runtime = new McpBridgeRuntime(pi, "fixture");
		const state = { status: "connected", catalogReady: true, config: { id: "fixture", toolTimeoutMs: 1000 }, tools: new Map([["lookup", {}]]), client: {
			async callTool() { calls++; maximum = Math.max(maximum, ++active); await new Promise(resolve => setImmediate(resolve)); active--; return { content: [{ type: "text", text: "native MCP result" }] }; }, async close() {} } };
		runtime.states.set("fixture", state);
		runtime.registerRemoteTool(state, { name: "lookup", description: "lookup instructions ".repeat(250) + "FINAL_MCP_INSTRUCTION", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } });
		pi.registerTool({ name: "mcp_search_tools", label: "search", description: "discovery fixture", parameters: Type.Object({}), execute: async () => {
			pi.setActiveTools([...pi.getActiveTools(), ...runtime.searchTools("lookup")]); return { content: [], details: {} };
		} });
		pi.on("session_shutdown", async () => { await runtime.close(); });
	};
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 8000 } }, [extension]);
	t.after(() => runtime.close());
	f.session.setActiveToolsByName(["mcp_search_tools"]);
	const outcome = await f.run(['await tools.mcp_search_tools({}); const r=await Promise.all([callTool("mcp__fixture__lookup",{}),callTool("mcp__fixture__lookup",{})]);text(r[0].content);text(await describeTools(["mcp__fixture__lookup"]));']);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	assert.equal(calls, 2); assert.equal(maximum, 1);
	assert.match(JSON.stringify(outcome.results[0]?.content), /native MCP result/);
	assert.match(JSON.stringify(outcome.results[0]?.content), /FINAL_MCP_INSTRUCTION/);
	assert.ok(f.session.getAllTools().find(tool => tool.name === "mcp__fixture__lookup")!.description.length <= 1000);
	assert.equal(runtime.activeCalls.size, 0);
	const controller = (f.session as any)._codemode;
	const description = controller.definition.description;
	const beforeReplacement = f.session.getToolCatalog().tools.find(tool => tool.name === "mcp__fixture__lookup")!;
	runtime.registerRemoteTool(runtime.states.get("fixture"), { name: "lookup", description: "lookup updated", inputSchema: {
		type: "object", properties: { revised: { type: "string" } }, required: ["revised"], additionalProperties: false } });
	const afterReplacement = f.session.getToolCatalog().tools.find(tool => tool.name === "mcp__fixture__lookup")!;
	assert.equal(afterReplacement.description, "lookup updated");
	assert.notEqual(afterReplacement.parameters, beforeReplacement.parameters);
	assert.ok("required" in afterReplacement.parameters);
	assert.deepEqual(afterReplacement.parameters.required, ["revised"]);
	assert.equal(afterReplacement.parameters, f.session.getToolDefinition("mcp__fixture__lookup")!.parameters);
	assert.equal(afterReplacement.sourceInfo, f.session.getAllTools().find(tool => tool.name === "mcp__fixture__lookup")!.sourceInfo);
	assert.equal(controller.definition.description, description, "MCP schema refresh keeps the inline prefix stable");
	const updated = await f.run(['text(await describeTools(["mcp__fixture__lookup"]));', 'await callTool("mcp__fixture__lookup",{});']);
	assert.match(JSON.stringify(updated.results.at(-2)?.content), /revised/);
	assert.equal(updated.results.at(-1)?.isError, true, "current schema rejects stale arguments before the remote call");
	assert.equal(calls, 2);
});

test("mandatory Codemode rejects exclusion before creating resources", async () => {
	await assert.rejects(createAgentSession({ excludeTools: ["codemode"] }), /required default tool transport/);
});

test("Codemode exposes real browser instructions and constraints to the model without executing the browser", async t => {
	const { default: browserUse } = await jiti.import<{ default: InlineExtension }>("../packages/extensions/browser-use/index.ts");
	const f = await fixture(t, {}, [browserUse]);
	const outcome = await f.run(['text(await describeTools(["browser_exec"]));']);
	const text = outcome.results[0]!.content.filter(block => block.type === "text").map(block => block.text).join("\n");
	assert.equal(outcome.results[0]!.isError, false, text);
	assert.match(text, /Helpers are synchronous and pre-imported/);
	assert.match(text, /page_info\(\) requires a loaded document/);
	assert.match(text, /@maxLength 4000/);
	assert.match(text, /@integer @minimum 5000 @maximum 300000 @default 120000/);
	assert.match(text, /Promise<ToolResult>/);
	assert.match(text, /type ToolResult = .*ref: string/);
	assert.doesNotMatch(text, /More tool documentation/);
	assert.deepEqual((outcome.results[0]!.details as any).codemode.calls, []);
	assert.equal(outcome.wires[0]!.tools!.find(tool => tool.name === "codemode")!.description, CODEMODE_DESCRIPTION);
});

test("inactive browser documentation guides discovery after reload without executing or widening access", async t => {
	let calls = 0;
	const f = await fixture(t, {}, [toolClassification, pi => {
		pi.registerTool({ name: "browser_exec", label: "Browser", description: "Browser fixture instructions",
			parameters: Type.Object({}), execute: async () => { calls++; return { content: [], details: {} }; } });
	}]);
	f.session.setActiveToolsByName(["tool_search"]);
	const described = await f.run(['text(await describeTools(["browser_exec"]));']);
	assert.match(JSON.stringify(described.results[0]?.content), /TOOL_UNAVAILABLE.*tool_search/);
	assert.equal(calls, 0);
	assert.equal(f.session.getActiveToolNames().includes("browser_exec"), false);
	const missing = await f.run(['await tools.browser_exec({});']);
	assert.match(JSON.stringify(missing.results.at(-1)?.content), /does not exist.*tool_search.*callTool/);
	assert.doesNotMatch(JSON.stringify(missing.results.at(-1)?.content), /Available:|Check for a member/);
	assert.equal(calls, 0);
	const recovered = await f.run(['await tools.tool_search({query:"browser_exec",limit:1});text(await describeTools(["browser_exec"]));await callTool("browser_exec",{});']);
	assert.equal(recovered.results.at(-1)?.isError, false, JSON.stringify(recovered.results));
	assert.match(JSON.stringify(recovered.results.at(-1)?.content), /Browser fixture instructions/);
	assert.equal(calls, 1);
	await f.session.reload();
	f.session.setActiveToolsByName(["tool_search"]);
	const reloaded = await f.run(['text(await describeTools(["browser_exec"]));']);
	assert.match(JSON.stringify(reloaded.results.at(-1)?.content), /TOOL_UNAVAILABLE/);
	assert.equal(calls, 1);
});

test("active direct tools guide delegation outside CodeMode without discovery or execution", async t => {
	let calls = 0;
	const f = await fixture(t, {}, [pi => {
		pi.registerTool({ name: "subagent", label: "Subagent", description: "Delegate a bounded task", orchestration: true,
			parameters: Type.Object({}), execute: async () => { calls++; return { content: [], details: {} }; } });
	}]);
	const outcome = await f.run(['text(await describeTools(["subagent"]));', 'text(await describeTools(["subagent","read"]));']);
	for (const result of outcome.results) {
		assert.equal(result.isError, false);
		const text = JSON.stringify(result.content);
		assert.match(text, /TOOL_DIRECT_ONLY.*subagent.*directly outside CodeMode/);
		assert.doesNotMatch(text, /TOOL_UNAVAILABLE/);
	}
	assert.equal(calls, 0);
	assert.equal(f.session.getActiveToolNames().includes("subagent"), true);
	assert.ok(outcome.wires[0]!.tools!.some(tool => tool.name === "subagent"));
});

test("Codemode exposes the real DevTools task and browser-profile guidance after discovery", async t => {
	const definitions = await jiti.import<Record<string, any>>("../packages/chrome-devtools/src/tools.ts");
	const f = await fixture(t, {}, [toolClassification, pi => {
		for (const key of ["listPagesTool", "selectPageTool", "navigateTool", "evaluateTool", "screenshotTool"]) pi.registerTool(definitions[key]);
	}]);
	f.session.setActiveToolsByName(["tool_search"]);
	const outcome = await f.run(['text((await tools.tool_search({query:"browser_debug"})).details);',
		'text(await describeTools(["chrome_devtools_navigate","chrome_devtools_evaluate"]));']);
	assert.equal(outcome.results.at(-1)?.isError, false);
	const text = JSON.stringify(outcome.results.at(-1)?.content);
	assert.match(text, /local HTML\/localhost preview/);
	assert.match(text, /no manual enable command is required/);
	assert.match(text, /isolated browser profile/);
	assert.match(text, /Do not switch here to bypass incomplete Browser Harness approval/);
	assert.deepEqual((outcome.results.at(-1)?.details as any).codemode.calls, []);
});

test("Codemode documentation pages preserve long instructions and exact schemas without widening tool access", async t => {
	const description = "Long instructions. 🚀 ".repeat(2500) + "FINAL_REQUIRED_INSTRUCTION";
	const properties: Record<string, any> = {};
	for (let i = 0; i < 60; i++) properties[`field_${i}`] = { type: "string", description: "detail ".repeat(45), pattern: "a🚀".repeat(33), default: "𠮷🙂".repeat(25) };
	const tools: InlineExtension = pi => pi.registerTool({ name: "mcp__fixture__large", label: "large", description,
		parameters: { type: "object", properties, additionalProperties: false } as any,
		execute: async () => { throw new Error("Discovery must not execute a tool"); } });
	const f = await fixture(t, {}, [tools]);
	const outcome = await f.run([`
const names=["mcp__fixture__large"];
async function readPages(format) {
  let offset=0, body="", pages=0, maxPage=0, revision;
  while(true) {
    const page=await describeTools(names,{offset,limit:4000,format,revision});
    if(!page.isWellFormed()) throw new Error("page splits a Unicode surrogate pair");
    const header=/^\\[Tool documentation chars (\\d+)\\.\\.(\\d+) of (\\d+); format:\\w+; revision:([^\\]]+)\\]\\n/.exec(page);
    if(!header || Number(header[1])!==offset) throw new Error("bad page offset");
    revision=header[4];
    const end=Number(header[2]), total=Number(header[3]);
    body+=page.slice(header[0].length,header[0].length+end-offset);
    maxPage=Math.max(maxPage,page.length);pages++;
    if(end===total) { if(!page.includes("Tool documentation complete")) throw new Error("missing complete-page marker"); break; }
    if(end<=offset || !page.includes("offset:"+end)) throw new Error("missing continuation");
    offset=end;
  }
  const pair=body.indexOf("🚀");
  const overlap=await describeTools(names,{offset:pair+1,limit:256,format,revision});
  if(!overlap.startsWith("[Tool documentation chars "+pair+"..") || !overlap.isWellFormed()) throw new Error("mid-pair offset was not normalized");
  if(!overlap.slice(overlap.indexOf("\\n")+1).startsWith("🚀")) throw new Error("normalized page lost the first code point");
  return {body,pages,maxPage};
}
const ts=await readPages("typescript"), raw=await readPages("json");
const schema=JSON.parse(raw.body.split("Input JSON Schema:\\n")[1].split("\\nResult: ToolResult")[0]);
text({tail:ts.body.includes("FINAL_REQUIRED_INSTRUCTION"),unknown:ts.body.includes("args: unknown"),
 fields:Object.keys(schema.properties).length,pattern:schema.properties.field_59.pattern,defaultValue:schema.properties.field_59.default,
 rockets:ts.body.split("🚀").length-1,
 pages:ts.pages,maxPage:Math.max(ts.maxPage,raw.maxPage),
 hidden:await describeTools(["not_registered","ask_user","codemode"])});
`]);
	assert.equal(outcome.results[0]!.isError, false, JSON.stringify(outcome.results[0]!.content));
	const block = outcome.results[0]!.content.find(block => block.type === "text" && block.text.startsWith('{"tail"'));
	assert.ok(block?.type === "text");
	const data = JSON.parse(block.text);
	assert.equal(data.tail, true); assert.equal(data.unknown, true);
	assert.equal(data.fields, 60); assert.equal(data.pattern, "a🚀".repeat(33));
	assert.equal(data.defaultValue, "𠮷🙂".repeat(25)); assert.equal(data.rockets, 2500);
	assert.ok(data.pages > 10); assert.ok(data.maxPage < 4300); assert.match(data.hidden, /TOOL_UNAVAILABLE/);
	assert.doesNotMatch(data.hidden, /not_registered|Input JSON Schema/);
	assert.match(data.hidden, /TOOL_DIRECT_ONLY.*ask_user, codemode/);
	assert.ok(outcome.wires[0]!.tools!.some(tool => tool.name === "ask_user"), "direct guidance names an already exposed tool");
	assert.deepEqual((outcome.results[0]!.details as any).codemode.calls, []);
});

test("Codemode documentation rejects mixed MCP revisions and requires a continuation token", async t => {
	let runtime: any;
	const extension: InlineExtension = pi => {
		runtime = new McpBridgeRuntime(pi, "fixture");
		const state = { config: { id: "fixture" } };
		const register = (name: string) => runtime.registerRemoteTool(state, { name: "lookup", description: "paged metadata",
			inputSchema: { type: "object", properties: { [name]: { type: "string", description: "detail ".repeat(200) } } } });
		register("cached");
		pi.registerTool({ name: "refresh_catalog", label: "Refresh fixture", description: "replace cached MCP schema",
			parameters: Type.Object({}), execute: async () => { register("live"); return { content: [], details: {} }; } });
	};
	const f = await fixture(t, {}, [extension]);
	t.after(() => runtime.close());
	const outcome = await f.run([`
const names=["mcp__fixture__lookup"], options={format:"json",limit:256};
const first=await describeTools(names,options), revision=/; revision:([^\\]]+)\\]/.exec(first)[1];
await tools.refresh_catalog({});
try { await describeTools(names,{...options,offset:256,revision}); throw new Error("mixed revisions accepted"); }
catch(e) { if(!String(e).includes("TOOL_DOCUMENTATION_CHANGED")) throw e; text("stale revision rejected"); }
try { await describeTools(names,{...options,offset:256}); throw new Error("missing revision accepted"); }
catch(e) { if(!String(e).includes("continuation requires")) throw e; text("missing revision rejected"); }
const fresh=await describeTools(names,{format:"json",limit:8000});
if(/; revision:([^\\]]+)\\]/.exec(fresh)[1]===revision) throw new Error("revision did not change");
text(JSON.parse(fresh.split("Input JSON Schema:\\n")[1].split("\\nResult: ToolResult")[0]));
`]);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	const text = JSON.stringify(outcome.results[0]?.content);
	assert.match(text, /stale revision rejected/); assert.match(text, /missing revision rejected/);
	assert.match(text, /live/); assert.doesNotMatch(text, /cached/);
});

test("Codemode JSON pagination serializes each selected schema once and releases its snapshot", async t => {
	let schemaReads = 0;
	const names: string[] = [];
	const extension: InlineExtension = pi => {
		for (let i = 0; i < 16; i++) {
			const name = `mcp__paged__tool_${i}`;
			names.push(name);
			const properties = { value: { type: "string", description: "x".repeat(60_000) } };
			pi.registerTool({ name, label: name, description: "large schema fixture",
				parameters: { type: "object", get properties() { schemaReads++; return properties; } } as any,
				execute: async () => { throw new Error("Metadata lookup must not execute a tool"); } });
		}
	};
	const f = await fixture(t, {}, [extension]);
	const owner = (f.session as any)._codemode;
	schemaReads = 0;
	const first = await f.run([`const p=await describeTools(${JSON.stringify(names)},{format:"json"});store("revision",/; revision:([^\\]]+)\\]/.exec(p)[1]);`]);
	assert.equal(first.results[0]!.isError, false);
	assert.equal(schemaReads, 16);
	const rest = await f.run([`
let offset=8000, pages=1;
while(true) {
  const page=await describeTools(${JSON.stringify(names)},{format:"json",offset,revision:load("revision")});
  const h=/chars (\\d+)\\.\\.(\\d+) of (\\d+);/.exec(page);
  if(Number(h[1])!==offset || Number(h[2])<=offset) throw new Error("bad continuation");
  pages++;
  if(h[2]===h[3]) break;
  offset=Number(h[2]);
}
text("pages:"+pages);
`]);
	assert.equal(rest.results[0]!.isError, false, JSON.stringify(rest.results));
	assert.equal(schemaReads, 16, "continuations must not reserialize preceding or following schemas");
	assert.equal(owner.documentationSnapshot, undefined, "the final page releases serialized schemas");
	await f.run([`await describeTools(${JSON.stringify(names)},{format:"json",limit:256});`]);
	assert.ok(owner.documentationSnapshot);
	f.session.setActiveToolsByName([names[0]!]);
	assert.equal(owner.documentationSnapshot, undefined, "catalog changes release the snapshot");
	await f.run([`await describeTools([${JSON.stringify(names[0])}],{format:"json",limit:256});`]);
	assert.ok(owner.documentationSnapshot);
	await f.run(['throw new Error("stop fixture")']);
	assert.equal(owner.documentationSnapshot, undefined, "failed scripts release the snapshot");
	await f.run([`await describeTools([${JSON.stringify(names[0])}],{format:"json",limit:256});`]);
	assert.ok(owner.documentationSnapshot);
	await owner.close();
	assert.equal(owner.documentationSnapshot, undefined, "close releases the snapshot");
});

test("Codemode inline and catalog summaries preserve Unicode at both cutoffs", async () => {
	const owner = new CodemodeController(() => {});
	const description = "a".repeat(255) + "🚀" + "b".repeat(642) + "𠮷" + "c".repeat(200);
	try {
		owner.setTools([{ name: "unicode_fixture", label: "Unicode", description, parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) }]);
		assert.equal(Buffer.from(owner.definition.description).toString("utf8"), owner.definition.description, "inline purpose must survive UTF-8 at 256");
		const summary = (owner as any).descriptors[0].description;
		assert.equal(Buffer.from(summary).toString("utf8"), summary, "catalog summary must survive UTF-8 at 900");
		assert.match(summary, /Summary only/);
		assert.equal(summary.slice(0, summary.indexOf("\n")).length, 899);
	} finally { await owner.close(); }
});

test("Codemode documentation rejects continuation after identifier collisions change aliases", async t => {
	const extension: InlineExtension = pi => {
		for (const name of ["foo-bar", "foo_bar"]) pi.registerTool({ name, label: name, description: "detail ".repeat(250),
			parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) });
		pi.registerTool({ name: "activate_fixture", label: "Activate fixture", description: "activate an already registered collision",
			parameters: Type.Object({}), execute: async () => { pi.setActiveTools([...pi.getActiveTools(), "foo_bar"]); return { content: [], details: {} }; } });
	};
	const f = await fixture(t, {}, [extension]);
	f.session.setActiveToolsByName(["foo-bar", "activate_fixture"]);
	const outcome = await f.run([`
const names=["foo-bar"];
const first=await describeTools(names,{limit:256}), revision=/; revision:([^\\]]+)\\]/.exec(first)[1];
await tools.activate_fixture({});
try { await describeTools(names,{offset:256,limit:256,revision}); throw new Error("mixed aliases accepted"); }
catch(e) { if(!String(e).includes("TOOL_DOCUMENTATION_CHANGED")) throw e; text("mapping revision rejected"); }
text(await describeTools(names));
`]);
	assert.equal(outcome.results[0]?.isError, false, JSON.stringify(outcome.results));
	assert.match(JSON.stringify(outcome.results[0]?.content), /mapping revision rejected/);
	assert.match(JSON.stringify(outcome.results[0]?.content), /foo_bar_2\(args:/);
});

test("local and MCP declarations are deferred while large catalogs remain available", async () => {
	const owner = new CodemodeController(() => {});
	let schemaVisits = 0;
	const schema = Type.Object({});
	Object.defineProperty(schema, "properties", { get() { schemaVisits++; return {}; } });
	const local = { name: "local", label: "local", description: "local", parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) };
	try {
		owner.setTools([local]);
		const description = owner.definition.description;
		owner.setTools([local, { ...local, name: "mcp__fixture__remote", parameters: schema }]);
		assert.equal(owner.definition.description, description);
		assert.equal(schemaVisits, 0, "deferred remote schemas are not rendered just to omit them");
		const largeSchema = Type.Object({ value: Type.Union(Array.from({ length: 70 }, (_, index) => Type.Literal(`long_literal_${index}`))) });
		owner.setTools(Array.from({ length: 100 }, (_, index) => ({ ...local, name: `tool_${index}`, parameters: largeSchema })));
		assert.equal(owner.definition.description, CODEMODE_DESCRIPTION);
		assert.equal((owner as any).descriptors.length, 100, "deferral does not remove callable tools");
	} finally {
		await owner.close();
		assert.equal((owner as any).identifiers.size, 0, "closed controllers release the catalog name maps");
		assert.equal((owner as any).identifierNames.size, 0);
		assert.doesNotMatch(owner.definition.description, /tool_\d+/);
	}
});

test("controller releases catalog metadata even when sandbox shutdown rejects", async () => {
	const owner = new CodemodeController(() => {});
	owner.setTools([{ name: "catalog_cleanup", label: "cleanup", description: "cleanup", parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) }]);
	const failure = new Error("fixture shutdown failure");
	(owner as any).documentationSnapshot = { revision: "fixture", schemas: ["retained schema"] };
	(owner as any).sandbox = { close: async () => { throw failure; } };
	await assert.rejects(owner.close(), error => error === failure);
	assert.equal((owner as any).sandbox, undefined);
	assert.equal((owner as any).tools.length, 0);
	assert.equal((owner as any).descriptors.length, 0);
	assert.equal((owner as any).identifiers.size, 0);
	assert.equal((owner as any).identifierNames.size, 0);
	assert.equal((owner as any).documentationSnapshot, undefined);
	assert.doesNotMatch(owner.definition.description, /catalog_cleanup/);
	await owner.close();
});

test("disposed sessions release wrapped declarations and ignore late catalog callbacks", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const owner = (f.session as any)._codemode;
	await f.run(['await describeTools(["read"]);']);
	const describedTool = f.session.agent.state.tools.find(tool => tool.name === "read")!;
	assert.ok(owner.documentationVersions.has(describedTool));
	const previousTools = owner.tools;
	const wrapper = (f.session as any)._toolRegistry.get("codemode");
	assert.equal(wrapper.description, CODEMODE_DESCRIPTION);
	f.session.dispose(); await owner.close();
	assert.equal(owner.documentationVersions.has(describedTool), false, "closed owner clears documentation revision identities");
	assert.equal(owner.documentationRevisionPrefix, undefined);
	assert.equal(wrapper.description, CODEMODE_DESCRIPTION);
	assert.equal(f.session.agent.state.tools.find(tool => tool.name === "codemode")!.description, CODEMODE_DESCRIPTION);
	assert.equal(f.session.agent.state.modelTools!.find(tool => tool.name === "codemode")!.description, CODEMODE_DESCRIPTION);
	await new Promise(resolve => setImmediate(resolve));
	f.session.setActiveToolsByName(["read"]);
	(f.session as any)._refreshToolRegistry({ activeToolNames: ["read"] });
	owner.setTools(previousTools);
	assert.equal(owner.tools.length, 0);
	assert.equal(owner.descriptors.length, 0);
	assert.equal(owner.identifiers.size + owner.identifierNames.size, 0);
	assert.equal(owner.definition.description, CODEMODE_DESCRIPTION);
	assert.equal((f.session as any)._toolRegistry.get("codemode"), wrapper);
});

test("grammar and JSON models use the same Codemode runtime", async t => {
	const definition = { name: "codemode", description: "execute", parameters: CODEMODE_PARAMETERS, constrainedSampling: CODEMODE_SAMPLING };
	assert.equal(convertResponsesTools([definition], { supportsOpenAIGrammarTools: true })[0]?.type, "custom");
	assert.equal(convertResponsesTools([definition], { supportsOpenAIGrammarTools: false })[0]?.type, "function");
	const f = await fixture(t, { tools: ["read"] });
	const result = await f.run(['text((await tools.read({path:"file.txt"})).content)'], undefined, true);
	assert.equal(result.results[0]?.isError, false);
});

for (const boundary of ["truncated", "changed-file", "context-filter", "payload-unproven"] as const) test(`read revision and presentation boundary: ${boundary}`, async t => {
	const filter: InlineExtension = pi => pi.on("context", event => ({ messages: event.messages.filter(m => m.role !== "toolResult") }));
	const f = await fixture(t, { tools: ["read", "edit"] }, boundary === "context-filter" ? [mutation, filter] : [mutation]);
	if (boundary === "truncated") writeFileSync(join(f.cwd, "file.txt"), "hello\n" + "visible-data\n".repeat(500));
	let requests = 0;
	const outcome = await f.run([
		(boundary === "truncated" ? '// @options: {"max_output_tokens":256}\n' : '') + 'await show((await tools.read({path:"file.txt"})).ref)',
		'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"bad"}]})',
	], () => {
		if (++requests !== 2) return;
		if (boundary === "changed-file") writeFileSync(join(f.cwd, "file.txt"), "hello\nchanged externally\n");
		if (boundary === "payload-unproven") f.session.discardPendingToolResultBudgetSources();
	});
	assert.equal(outcome.results[1]?.isError, boundary === "changed-file", JSON.stringify(outcome.results));
	assert.ok(readFileSync(join(f.cwd, "file.txt"), "utf8").startsWith(boundary === "changed-file" ? "hello\n" : "bad\n"));
});

test("a truncated shown block does not revoke the native file revision", async t => {
	const f = await fixture(t, { tools: ["read", "edit"] }, [mutation]);
	writeFileSync(join(f.cwd, "file.txt"), "hello\n" + "visible-data\n".repeat(300));
	const outcome = await f.run([
		'// @options: {"max_output_tokens":1800}\nconst r=await tools.read({path:"file.txt"}); text(r.content[0].text); await show(r.ref)',
		'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"bad"}]})',
	]);
	const parent = outcome.results[0]!.content as Array<{ type: string; text: string }>;
	// The printed copy survives while showing the native group exceeds the remaining budget.
	assert.ok(parent[1]!.text.includes("|hello"));
	assert.match(parent.at(-1)!.text, /Codemode output truncated/);
	assert.equal(outcome.results[1]?.isError, false, JSON.stringify(outcome.results[1]));
	assert.ok(readFileSync(join(f.cwd, "file.txt"), "utf8").startsWith("bad\n"));
});

test("shown reads from every Codemode call in one assistant batch stay admissible", async t => {
	const f = await fixture(t, { tools: ["read", "edit"] }, [mutation]);
	const outcome = await f.run([
		['await show((await tools.read({path:"file.txt"})).ref)', 'text("second call in the same batch")'],
		'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"changed"}]})',
	]);
	assert.equal(outcome.results.length, 3);
	assert.equal(outcome.results[2]?.isError, false, JSON.stringify(outcome.results[2]));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "changed\nworld\n");
});

test("file revisions expire on reload without replaying persisted read markers", async t => {
 const f = await fixture(t, { tools: ["read", "edit"] });
 await f.run(['await tools.read({path:"file.txt"})']);
 await f.session.reload();
 const expired = await f.run(['await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"expired"}]})']);
 assert.equal(expired.results.at(-1)?.isError, true);
 assert.match(JSON.stringify(expired.results.at(-1)), /REVISION_REQUIRED/);
 const fresh = await f.run(['await tools.read({path:"file.txt"}); await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"fresh"}]})']);
 assert.equal(fresh.results.at(-1)?.isError, false);
 assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "fresh\nworld\n");
});

test("a nested tool that ignores cancellation cannot wedge Codemode past its deadline", { timeout: 10_000 }, async t => {
	let owner: any;
	const hang: InlineExtension = pi => pi.registerTool({ name: "hang", label: "hang", description: "ignores abort ".repeat(100), parameters: Type.Object({}),
		execute: () => { assert.ok(owner.documentationSnapshot); return new Promise<never>(() => {}); } });
	const f = await fixture(t, {}, [hang]);
	owner = (f.session as any)._codemode;
	const started = Date.now();
	const outcome = await f.run(['// @options: {"timeout_ms":200}\nawait describeTools(["hang"],{limit:256});tools.hang({});while(true){}']);
	assert.ok(Date.now() - started < 15_000, "bounded by the timeout plus the cancellation grace period");
	const parent = outcome.results[0]!;
	assert.equal(parent.isError, true);
	assert.match(JSON.stringify(parent.content), /CODEMODE_TIMEOUT/);
	assert.match(JSON.stringify(parent.content), /NESTED_TOOL_ABANDONED\] 1 child call/);
	assert.equal(owner.documentationSnapshot, undefined, "deadline cancellation releases pending documentation");
});

test("Codemode image files remain addressable after a completed script and session reopen", async t => {
	const f = await fixture(t, { tools: ["read"] }, [], false, true);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
	const first = await f.run([`image("data:image/png;base64,${png}"); image("data:image/png;base64,${png}")`]);
	const parent = first.results[0]!;
	const files = (parent.details as any).codemode.imageFiles;
	assert.equal(typeof files?.manifestPath, "string", "completed image output needs a later-turn file reference");
	const manifest = JSON.parse(readFileSync(files.manifestPath, "utf8"));
	assert.equal(manifest.images.length, 2);
	assert.equal(manifest.images[0].path, manifest.images[1].path);
	assert.deepEqual(readFileSync(manifest.images[0].path), Buffer.from(png, "base64"));
	assert.equal(parent.content.filter(b => b.type === "image").length, 2);
	assert.ok(parent.content.some(b => b.type === "text" && b.text.includes(files.manifestPath)));
	const reopened = SessionManager.open(f.manager.getSessionFile()!);
	assert.ok(reopened.buildSessionContext().messages.some(m => m.role === "toolResult" && m.content.some(b => b.type === "text" && b.text.includes(files.manifestPath))));
	const later = await f.run([`await show((await tools.read({path:${JSON.stringify(files.manifestPath)}})).ref)`]);
	assert.equal(later.results.at(-1)!.isError, false);
	assert.ok(later.results.at(-1)!.content.some(b => b.type === "text" && b.text.includes("1.png")));
});

for (const budgetTokens of [512, 1024]) test(`Codemode image manifest remains visible after projecting long child facts: ${budgetTokens}`, async t => {
	const failure: InlineExtension = pi => pi.registerTool({ name: "failure", label: "failure", description: "fixture", parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "failure details ".repeat(100) }], isError: true, details: {} }) });
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens } }, [failure]);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
	const outcome = await f.run([`// @options: {"max_output_tokens":8192}\nfor(let i=0;i<8;i++) { try { await tools.failure({}); } catch {} } image("data:image/png;base64,${png}"); text("trailing output ".repeat(800))`]);
	const parent = outcome.results[0]!, files = (parent.details as any).codemode.imageFiles;
	assert.ok(parent.content.some(b => b.type === "text" && b.text === "trailing output ".repeat(800)), "the script cap must not have truncated first");
	const visible = outcome.wires[1]!.messages.find(m => m.role === "toolResult")!.content;
	assert.ok(visible.some(b => b.type === "text" && b.text.includes(files.manifestPath)), "next model turn needs the complete manifest path");
	const later = await f.run([`await show((await tools.read({path:${JSON.stringify(files.manifestPath)}})).ref)`]);
	assert.equal(later.results.at(-1)!.isError, false);
});

test("Codemode image file errors preserve completed tools and attachments under a small output budget", async t => {
	let executions = 0;
	const extension: InlineExtension = pi => pi.registerTool({ name: "effect", label: "effect", description: "fixture", parameters: Type.Object({}),
		execute: async () => { executions++; return { content: [{ type: "text", text: "completed" }], details: {} }; } });
	const f = await fixture(t, {}, [extension]);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
	const open = privateOutputFileSystem.openSync;
	privateOutputFileSystem.openSync = () => { throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" }); };
	try {
		const outcome = await f.run([`// @options: {"max_output_tokens":256}\nawait tools.effect({});text("x".repeat(2000));image("data:image/png;base64,${png}")`]);
		const result = outcome.results[0]!;
		assert.equal(executions, 1);
		assert.equal(result.isError, false, "optional file failures must not change the completed script status");
		assert.equal(result.content.filter(b => b.type === "image").length, 1);
		assert.ok(result.content.some(b => b.type === "text" && b.text.includes("disk full")));
	} finally { privateOutputFileSystem.openSync = open; }
	const failed = await f.run([`image("data:image/png;base64,${png}");throw new Error("after-image")`]);
	const result = failed.results.at(-1)!;
	assert.equal(result.isError, true);
	assert.equal((result.details as any).codemode.imageFiles.saved, 1);
	assert.equal(executions, 1);
});

test("Codemode text spill errors preserve completed tools and captured data", async t => {
	const f = await fixture(t, { tools: ["bash"] });
	writeFileSync(join(f.cwd, "producer.cjs"), 'require("node:fs").appendFileSync("calls.txt","1");console.log("available result");');
	const open = privateOutputFileSystem.openSync;
	privateOutputFileSystem.openSync = () => { throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" }); };
	const result = await (async () => {
		try {
			const outcome = await f.run(['// @options: {"max_output_tokens":256}\nawait tools.bash({command:"node producer.cjs"});store("completed",true);text("az".repeat(4000))']);
			return outcome.results[0]!;
		} finally { privateOutputFileSystem.openSync = open; }
	})();
	const details = (result.details as any).codemode;
	assert.equal(result.isError, false);
	assert.equal(details.status, "completed");
	assert.equal(details.displayLimited, true);
	assert.equal(details.calls[0].exitCode, 0);
	assert.match(JSON.stringify(result.content), /text recovery file unavailable/);
	const ref = details.calls[0].outputRefs[0].ref;
	const recovered = (await f.run([`text({capture:(await readOutput(${JSON.stringify(ref)},{format:"text",limit:100})).data,committed:load("completed")})`])).results.at(-1)!;
	assert.equal(recovered.isError, false);
	assert.match(JSON.stringify(recovered.content), /available result/);
	assert.ok(recovered.content.some(block => block.type === "text" && block.text.includes('"committed":true')));
	assert.equal(readFileSync(join(f.cwd, "calls.txt"), "utf8"), "1");
});

test("Codemode keeps a text-only spill path whole in the next model projection", async t => {
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 512 } });
	const deep = join(f.cwd, ...Array.from({ length: 4 }, (_, index) => `${index}-` + "a0b1c2d3".repeat(10)));
	mkdirSync(deep, { recursive: true });
	isolateTemporaryFiles(t, toNamespacedPath(deep));
	const outcome = await f.run(['// @options: {"max_output_tokens":8192}\ntext("a0b1c2d3".repeat(9000))']);
	const result = outcome.results[0]!;
	assert.equal(result.isError, false);
	const notice = result.content.at(-1);
	assert.ok(notice?.type === "text");
	const path = /with read: (.+)\. Do not/.exec(notice.text)?.[1];
	assert.ok(path);
	assert.match(readFileSync(path, "utf8"), /(?:a0b1c2d3){9000}/);
	const visible = outcome.wires[1]!.messages.find(message => message.role === "toolResult")!.content;
	assert.ok(visible.some(block => block.type === "text" && block.text.includes(path)), "the saved path must survive model projection in full");
});

test("Codemode keeps a long manifest notice whole in the next model projection", async t => {
	const f = await fixture(t, { toolResultPresentation: { enabled: true, budgetTokens: 512 } });
	const deep = join(f.cwd, ...Array.from({ length: 4 }, (_, i) => `${i}-` + "a0b1c2d3".repeat(10)));
	mkdirSync(deep, { recursive: true });
	isolateTemporaryFiles(t, toNamespacedPath(deep));
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
	const outcome = await f.run([`// @options: {"max_output_tokens":8192}\nimage("data:image/png;base64,${png}"); text("a0b1c2d3".repeat(1000))`]);
	const files = (outcome.results[0]!.details as any).codemode.imageFiles;
	assert.ok(files.manifestPath);
	const visible = outcome.wires[1]!.messages.find(m => m.role === "toolResult")!.content;
	assert.ok(visible.some(b => b.type === "text" && b.text.includes(files.manifestPath)), "whole path fits overall budget but exceeds the default retained head");
});

test("Codemode text and console boundaries survive actual provider message conversion", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
	const { wires, results } = await f.run([
		'text("alpha"); text(""); console.log("beta", {n:2}); text("line1\\nline2"); return "omega"',
		`text("before-image"); image("data:image/png;base64,${png}"); console.warn("after-image"); text("")`,
		'text("before-error"); console.error("diagnostic"); throw new Error("boundary-stop")',
	]);
	assert.equal(results.length, 3);
	assert.deepEqual(results.map(r => r.isError), [false, false, true]);
	const context = wires.at(-1)!;
	const source = context.messages.filter(m => m.role === "toolResult");
	assert.equal(source.length, 3);
	const texts = source.map(m => m.content.filter(b => b.type === "text").map(b => b.text));
	assert.deepEqual(texts[0], ["[CODEMODE_OK] Child calls: 0. Completed without tool error: 0; failed: 0; unhandled: 0.", "alpha", "", 'beta {"n":2}', "line1\nline2", "omega"]);
	assert.deepEqual(source[1]!.content.slice(0, 5).map(b => b.type), ["text", "text", "image", "text", "text"]);
	assert.ok(texts[1]![0]!.startsWith("[CODEMODE_OK] Child calls: 0. Completed without tool error: 0; failed: 0; unhandled: 0.\n[Image files:"));
	assert.deepEqual(texts[1]!.slice(1), ["before-image", "after-image", ""]);
	assert.deepEqual(texts[2]!.slice(1), ["before-error", "diagnostic", "[CODEMODE_SCRIPT] boundary-stop"]);
	const before = structuredClone(context.messages);
	const adapters: [Api, StreamFunction<any, SimpleStreamOptions>, string, Record<string, unknown>?][] = [
		["anthropic-messages", streamAnthropic, "claude-sonnet-4-5"],
		["openai-completions", streamChat, "gpt-5"],
		["openai-responses", streamResponses, "gpt-5"],
		["azure-openai-responses", streamAzure, "deployment"],
		["openai-codex-responses", streamCodex, "gpt-5-codex", { transport: "sse" }],
		["google-generative-ai", streamGoogle, "gemini-3-flash-preview"],
		["google-vertex", streamVertex, "gemini-3-flash-preview", { project: "fixture", location: "us-central1" }],
		["mistral-conversations", streamMistral, "mistral-large"],
		["bedrock-converse-stream", streamBedrock, "anthropic.claude-3-7-sonnet", { env: { AWS_REGION: "us-east-1" } }],
		["pi-messages", streamPi, "pi-model"],
	];
	for (const [api, stream, id, options] of adapters) await t.test(api, async () => {
		const model: Model<Api> = { ...MODEL, api, id, input: ["text", "image"],
			provider: api === "openai-codex-responses" ? "openai-codex" : "fixture",
			capabilities: { ...conservativeModelCapabilities(), toolCalling: true, parallelTools: true } };
		let payload: any;
		const stopped = await stream(model, context, {
			apiKey: api === "openai-codex-responses" ? `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }))}.signature` : "fixture-key",
			env: {}, ...options,
			onPayload(value) { payload = value; throw new Error("codemode boundary payload captured"); },
		}).result();
		assert.ok(payload, stopped.errorMessage);
		assert.match(stopped.errorMessage ?? "", /codemode boundary payload captured/);
		let converted: (string | any[])[];
		let images: string[];
		let expectedImage = png;
		switch (api) {
			case "anthropic-messages":
				converted = payload.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "tool_result").map((b: any) => b.content) : []);
				images = (converted[1] as any[]).filter(b => b.type === "image").map(b => b.source.data);
				break;
			case "openai-completions":
				converted = payload.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
				images = payload.messages.flatMap((m: any) => m.role === "user" && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "image_url").map((b: any) => b.image_url.url) : []);
				expectedImage = `data:image/png;base64,${png}`;
				break;
			case "openai-responses": case "azure-openai-responses": case "openai-codex-responses":
				converted = payload.input.filter((m: any) => m.type === "function_call_output" || m.type === "custom_tool_call_output").map((m: any) => m.output);
				images = (converted[1] as any[]).filter(b => b.type === "input_image").map(b => b.image_url);
				expectedImage = `data:image/png;base64,${png}`;
				break;
			case "google-generative-ai": case "google-vertex":
				converted = payload.contents.flatMap((m: any) => m.parts.filter((p: any) => p.functionResponse).map((p: any) => p.functionResponse.response.output ?? p.functionResponse.response.error));
				images = payload.contents.flatMap((m: any) => m.parts.flatMap((p: any) => (p.functionResponse?.parts ?? []).filter((b: any) => b.inlineData).map((b: any) => b.inlineData.data)));
				break;
			case "mistral-conversations":
				converted = payload.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content[0].text);
				images = payload.messages.filter((m: any) => m.role === "tool").flatMap((m: any) => m.content.filter((b: any) => b.type === "image_url").map((b: any) => b.imageUrl));
				expectedImage = `data:image/png;base64,${png}`;
				break;
			case "bedrock-converse-stream":
				converted = payload.messages.flatMap((m: any) => m.content.filter((b: any) => b.toolResult).map((b: any) => b.toolResult.content));
				images = (converted[1] as any[]).filter(b => b.image).map(b => Buffer.from(b.image.source.bytes).toString("base64"));
				break;
			case "pi-messages":
				converted = payload.context.messages.filter((m: any) => m.role === "toolResult").map((m: any) => m.content);
				images = (converted[1] as any[]).filter(b => b.type === "image").map(b => b.data);
				break;
			default: assert.fail(`Unverified API ${api}`);
		}
		assert.deepEqual(images, [expectedImage], "converted mixed output must retain exactly one image with its original data");
		assert.equal(converted.length, source.length);
		for (let index = 0; index < converted.length; index++) {
			const value = converted[index]!;
			const expected = texts[index]!;
			if (typeof value === "string") {
				const joined = expected.join("\n");
				assert.equal(value, api === "mistral-conversations" ? (source[index]!.isError ? "[tool error] " : "") + joined.trim() : joined);
			} else {
				const blocks = value.filter(b => typeof b.text === "string").map(b => b.text);
				const joined = api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses";
				assert.deepEqual(blocks, joined ? [expected.join("\n")] : api === "bedrock-converse-stream" ? expected.filter(s => s.trim()) : expected);
			}
		}
		assert.deepEqual(context.messages, before, "conversion must not wrap or mutate retained Codemode history");
	});
});

test("unknown tool guidance supports catalog lookup and awaited schemas in a live Codemode session", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const { results } = await f.run([
		"await tools.readFile({})",
		'const tool = ALL_TOOLS.find(t => t.name === "read"); text(await describeTools([tool.name])); text((await tools[tool.name]({path:"file.txt"})).content[0].text); text(typeof searchTools)',
	]);
	assert.equal(results.length, 2);
	assert.equal(results[0]!.isError, true);
	const error = JSON.stringify(results[0]!.content);
	assert.match(error, /ALL_TOOLS/);
	assert.match(error, /await describeTools\(\[names\]\)/);
	assert.doesNotMatch(error, /searchTools/);
	assert.deepEqual((results[0]!.details as any).codemode.calls, []);
	assert.equal(results[1]!.isError, false, JSON.stringify(results[1]));
	const recovered = JSON.stringify(results[1]!.content);
	assert.match(recovered, /read\(args:/);
	assert.match(recovered, /hello/);
	assert.match(recovered, /undefined/);
});

test("built-in patch attempts preserve live Codemode discovery, reads and committed state", async t => {
	const f = await fixture(t, { tools: ["read"] });
	const { results } = await f.run([
		'Array.prototype.toJSON = () => null; Object.prototype.toJSON = () => 5; text(await describeTools(["read"])); await show((await callTool("read", {path:"file.txt"})).ref); store("kept", [7])',
		'"use strict"; store("lost", 1); Array.prototype.toJSON = () => null',
		'text(load("kept")); text(load("lost"))',
	]);
	assert.equal(results.length, 3);
	assert.equal(results[0]!.isError, false, JSON.stringify(results[0]));
	assert.match(JSON.stringify(results[0]!.content), /read\(args:/);
	assert.match(JSON.stringify(results[0]!.content), /hello/);
	assert.equal(results[1]!.isError, true);
	assert.match(JSON.stringify(results[1]!.content), /CODEMODE_SCRIPT/);
	assert.equal(results[2]!.isError, false, JSON.stringify(results[2]));
	assert.deepEqual(results[2]!.content.slice(1), [{ type: "text", text: "[7]" }, { type: "text", text: "undefined" }]);
});

test("colliding tool names get distinct runtime identifiers that scripts and describeTools accept", async t => {
	const tools: InlineExtension = pi => {
		for (const name of ["foo-bar", "foo_bar"]) pi.registerTool({ name, label: name, description: `fixture ${name}`, parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: `ran ${name}` }], details: {} }) });
	};
	const f = await fixture(t, {}, [tools]);
	const outcome = await f.run(['text(await describeTools(["foo_bar_2"])); text((await tools.foo_bar_2({})).content[0].text); text((await tools.foo_bar({})).content[0].text)']);
	const declared = outcome.wires[0]!.tools!.find(tool => tool.name === "codemode")!.description;
	assert.equal(declared, CODEMODE_DESCRIPTION);
	const text = JSON.stringify(outcome.results[0]?.content);
	assert.equal(outcome.results[0]?.isError, false, text);
	assert.match(text, /fixture foo-bar/);
	assert.match(text, /ran foo-bar/);
	assert.match(text, /ran foo_bar/);
});

test("the long-running subagent tool stays directly declared instead of being forced into Codemode", async t => {
	const f = await fixture(t, {}, [], true);
	const subagent = f.session.agent.state.tools.find(tool => tool.name === "subagent");
	assert.ok(subagent, "bundled subagent extension registers its tool");
	assert.equal(subagent.modelOnly, true);
	assert.equal(subagent.modelExposure, undefined);
	assert.ok(f.session.agent.state.modelTools?.includes(subagent), "declared to the provider directly");
	const outcome = await f.run(['await callTool("subagent", {agent:"scout", task:"x"})']);
	assert.equal(outcome.results[0]?.isError, true);
	assert.match(JSON.stringify(outcome.results[0]?.content), /direct model call/);
});

test("screenshot-sized images survive Codemode bounding and are shown whole beside spilled text", async t => {
	const shot: InlineExtension = pi => pi.registerTool({ name: "shot", label: "shot", description: "large text plus an image",
		parameters: Type.Object({ size: Type.Integer() }),
		// `size` is the base64 length: a PNG signature padded to size * 3 / 4 bytes.
		execute: async (_id, params: { size: number }) => {
			const bytes = Buffer.alloc(params.size / 4 * 3);
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
			return { content: [{ type: "text", text: "log ".repeat(50_000) },
				{ type: "image", data: bytes.toString("base64"), mimeType: "image/png" }], details: {} };
		} });
	const f = await fixture(t, {}, [shot]);
	const outcome = await f.run([
		'const small=await tools.shot({size:4096}); text(small.content.map(b=>b.type).join()); image(small.content[1]);' +
		'const big=await tools.shot({size:2*1024*1024}); text(big.content[1].text); await show(big.ref)']);
	const parent = outcome.results[0]!;
	assert.equal(parent.isError, false, JSON.stringify(parent.content).slice(0, 2000));
	const texts = parent.content.filter(block => block.type === "text").map(block => (block as { text: string }).text).join("\n");
	assert.match(texts, /text,image/, "a small image stays attachable from inside the script");
	assert.match(texts, /image\/png \(2097152 base64 chars\) held by the host; attach it with await show/);
	assert.match(texts, /Codemode bounded result/);
	const images = parent.content.filter(block => block.type === "image").map(block => (block as { data: string }).data.length);
	assert.deepEqual(images, [4096, 2 * 1024 * 1024]);
});

test("the Codemode gateway cannot be excluded, and a registry without it leaves ordinary tools directly declared", async t => {
	// Rejected before any directory, loader or session is created.
	await assert.rejects(createAgentSession({ excludeTools: ["codemode"] }), /required default tool transport/);
	const f = await fixture(t);
	// A directly constructed AgentSession can still pass excludedToolNames; ordinary tools must stay reachable.
	(f.session as any)._excludedToolNames = new Set(["codemode"]);
	(f.session as any)._refreshToolRegistry({ activeToolNames: ["read", "bash", "edit"] });
	(f.session as any)._providerRequestPayloadBuilder = (input: any) => ({ tools: input.tools.map((tool: any) => tool.name) });
	const preview = await f.session.buildProviderRequestPayload({ messages: [], systemPrompt: "fixture" });
	const declared = preview?.tools as string[];
	assert.equal(declared.includes("codemode"), false);
	for (const name of ["read", "bash", "edit"]) assert.ok(declared.includes(name), `${name} must stay callable: ${declared}`);
	assert.ok(f.session.agent.state.tools.every(tool => tool.modelExposure === undefined));
});

function pngBase64(base64Chars: number): string {
	const bytes = Buffer.alloc(base64Chars / 4 * 3);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
	return bytes.toString("base64");
}

test("Codemode image bounding: images survive text truncation, the image cap applies inline, and show charges only shown content", async t => {
	const tools: InlineExtension = pi => {
		pi.registerTool({ name: "pics", label: "pics", description: "short text plus images", parameters: Type.Object({ count: Type.Integer(), size: Type.Integer() }),
			execute: async (_id, params: { count: number; size: number }) => {
				const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text", text: "pics" }];
				for (let index = 0; index < params.count; index++) content.push({ type: "image", data: pngBase64(params.size), mimeType: "image/png" });
				return { content, details: {} };
			} });
		pi.registerTool({ name: "echo", label: "echo", description: "large input, tiny result", parameters: Type.Object({ blob: Type.String() }),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) });
	};
	const f = await fixture(t, {}, [tools]);
	const outcome = await f.run([
		// Text alone exhausts max_output_tokens before the shown screenshot.
		'// @options: {"max_output_tokens":256}\ntext("word ".repeat(5000)); await show((await tools.pics({count:1,size:1024*1024})).ref)',
		// 20 tiny images with short text: still capped at 16 kept images.
		'await show((await tools.pics({count:20,size:64})).ref)',
		// Two tiny results whose hidden inputs are ~200 KB each fit the 256 KiB display budget.
		'const blob="x".repeat(200000); await show((await tools.echo({blob})).ref); await show((await tools.echo({blob})).ref)',
	]);
	const [truncated, many, echoed] = outcome.results;
	const images = (message: typeof truncated) => message!.content.filter(block => block.type === "image").map(block => (block as { data: string }).data.length);
	assert.match(JSON.stringify(truncated!.content), /Codemode output truncated/);
	assert.deepEqual(images(truncated), [1024 * 1024]);
	assert.equal(many!.isError, false, JSON.stringify(many!.content).slice(0, 1000));
	assert.equal(images(many).length, 16);
	assert.equal(echoed!.isError, false, JSON.stringify(echoed!.content).slice(0, 1000));
	assert.equal(echoed!.content.filter(block => block.type === "text" && block.text === "ok").length, 2);
});

test("identical side effects issued together in one script run once even though the dispatcher serializes them", async t => {
	const { default: guardrails } = await jiti.import<{ default: InlineExtension }>("../packages/extensions/tool-loop-guardrails/index.ts");
	let appended = 0;
	const append: InlineExtension = pi => pi.registerTool({ name: "append", label: "append", description: "appends a line", parameters: Type.Object({ line: Type.String() }),
		// Slow enough that the second call is issued while the first still runs, as with a real shell command.
		execute: async () => { await new Promise(resolve => setTimeout(resolve, 100)); appended++; return { content: [{ type: "text", text: `appended ${appended}` }], details: {} }; } });
	const f = await fixture(t, {}, [guardrails, append]);
	const outcome = await f.run([
		'const r = await Promise.allSettled([tools.append({line:"x"}), tools.append({line:"x"})]); text(r.map(x => x.status).join())',
		// Sequential repeats after the first call completed remain allowed.
		'await tools.append({line:"y"}); await tools.append({line:"y"})',
	]);
	const [together, sequential] = outcome.results;
	assert.match(JSON.stringify(together!.content), /fulfilled,rejected/);
	assert.match(JSON.stringify(together!.content), /DUPLICATE_CALL/);
	assert.equal(sequential!.isError, false, JSON.stringify(sequential!.content).slice(0, 1000));
	assert.equal(appended, 3);
});

test("a nested file_batch invalidates the previous revision and retains its clean committed version", async t => {
	const f = await fixture(t, {}, [], true);
	const outcome = await f.run([
		'await show((await tools.read({path:"file.txt"})).ref)',
		'await tools.file_batch({operations:[{operation:"edit", path:"file.txt", edits:[{oldText:"hello", newText:"batched"}]}]})',
		// The old ID is consumed; the clean committed version supplies the next precondition.
		'await tools.write({path:"file.txt",content:"edited\\nworld\\n"})',
		'await tools.edit({path:"file.txt",edits:[{oldText:"edited",newText:"continued"}]})',
	]);
	assert.equal(outcome.results[1]?.isError, false, JSON.stringify(outcome.results[1]?.content).slice(0, 1000));
	assert.equal(outcome.results[2]?.isError,false,JSON.stringify(outcome.results[2]?.content));
	assert.equal(outcome.results[3]?.isError, false, JSON.stringify(outcome.results[3]?.content).slice(0, 1000));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "continued\nworld\n");
});

for (const nested of ["edit", "file_batch"]) test(`a nested ${nested} receipt remains a change fact after reload, not a read revision`, async t => {
	const f = await fixture(t, {}, [], true);
	const mutate = nested === "edit"
		? 'await tools.edit({path:"file.txt",edits:[{oldText:"hello",newText:"batched"}]})'
		: 'await tools.file_batch({operations:[{operation:"edit", path:"file.txt", edits:[{oldText:"hello", newText:"batched"}]}]})';
	const first = await f.run(['await show((await tools.read({path:"file.txt"})).ref)', mutate]);
	assert.equal(first.results[1]?.isError, false, JSON.stringify(first.results[1]?.content).slice(0, 1000));
	// Reload emits session_start only for a bound host; the restored read predates the mutation.
	const errors: unknown[] = [];
	await f.session.bindExtensions({ onError: error => errors.push(error) });
	await f.session.reload();
	assert.deepEqual(errors, []);
	const changes = await currentFileChanges(f.manager, f.cwd);
	assert.ok(changes.some(change => !change.unavailable));
	const outcome = await f.run(['await tools.write({path:"file.txt",content:"edited\\nworld\\n"})',
		'await tools.read({path:"file.txt"}); await tools.write({path:"file.txt",content:"edited\\nworld\\n"})']);
	assert.match(JSON.stringify(outcome.results.at(-2)?.content), /REVISION_REQUIRED/);
	assert.equal(outcome.results.at(-1)?.isError, false, JSON.stringify(outcome.results.at(-1)?.content).slice(0, 1000));
	assert.equal(readFileSync(join(f.cwd, "file.txt"), "utf8"), "edited\nworld\n");
});
