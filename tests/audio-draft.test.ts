import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { lazyStream, type Context } from "@super-pi/ai";
import { getModel } from "@super-pi/ai/compat";
import { parseAudioPath, parseImagePaths } from "../packages/coding-agent/src/core/image-attachments.ts";
import { alphaModelRuntime, alphaSession, ALPHA_MODEL } from "./helpers/alpha-session.ts";
import { fixtureWav } from "./helpers/media-wav.ts";
import { response } from "./helpers/selected-integration-fixture.ts";

const codex = getModel("openai-codex", "gpt-6.3-astra")!;
const api = getModel("openai", "gpt-6.3-astra")!;
const reader = { mediaReader: true, settings: { executionEnvironment: "trusted-host" } };
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(yes => { resolve = yes; });
	return { promise, resolve };
}

test("audio path syntax is explicit and local, with no implication for pasted text", () => {
	assert.equal(parseAudioPath(' "a b.wav" '), "a b.wav");
	assert.equal(parseAudioPath(String.raw`"C:\work\a b.wav"`), String.raw`C:\work\a b.wav`);
	assert.equal(parseImagePaths('"/work/clip.wav"'), undefined);
	assert.equal(parseAudioPath("@clip.wav"), "@clip.wav");
	assert.deepEqual(parseImagePaths("@photo.png", true), ["@photo.png"]);
	assert.equal(parseImagePaths("@photo.png"), undefined);
	for (const path of ["", "a b", '"a" "b"', '"a', "http://example.test/a", "//server/share/a", "@//server/share/a", "a\nb", "file:///tmp/x"])
		assert.equal(parseAudioPath(path), undefined, path);
});

test("TUI reads only on explicit selection, keeps a failed preflight and submits its immutable WAV once", async () => {
	const wires: Context[] = [];
	const runtime = alphaModelRuntime((model, ctx) => lazyStream(model, async () => { wires.push(ctx); return response(model, []); }));
	const f = await alphaSession({ ...reader, runtime });
	try {
		await f.mode.init();
		const ui = f.internal;
		const path = join(f.root, "@clip one.wav");
		writeFileSync(path, fixtureWav());
		f.session.agent.state.model = codex;
		f.input.write(`\x1b[200~"${path}"\x1b[201~`);
		await turn();
		assert.equal(ui.editor.getText(), '"' + path + '"');
		assert.equal(ui.audioDraft, undefined);
		f.mode.clearEditor();
		let submitted: Promise<void> | undefined;
		const submit = ui.defaultEditor.onSubmit;
		ui.defaultEditor.onSubmit = (text: string) => submitted = submit(text);
		const history: string[] = [];
		const add = ui.editor.addToHistory.bind(ui.editor);
		ui.editor.addToHistory = (text: string) => { history.push(text); add(text); };
		f.input.write('/audio "@clip one.wav"\r');
		await submitted;
		const draft = ui.audioDraft?.ready;
		assert.ok(draft);
		assert.equal(draft.audio.source, "@clip one.wav");
		assert.equal(draft.audio.durationSeconds, 1);
		const bytes = Buffer.from(draft.audio.data, "base64");
		assert.equal(bytes.length, 32044);
		assert.equal(bytes.includes("private"), false);
		assert.deepEqual(bytes.subarray(44), fixtureWav().subarray(60));
		writeFileSync(path, "changed");
		f.session.agent.state.model = api;
		f.input.write("listen\r");
		await submitted;
		assert.equal(ui.audioDraft.ready, draft);
		assert.equal(ui.editor.getText(), "listen");
		assert.equal(wires.length, 0);
		assert.deepEqual(history, []);
		f.session.agent.state.model = codex;
		f.input.write("\r");
		await submitted;
		assert.equal(ui.audioDraft, undefined);
		assert.equal(draft.accepted, true);
		assert.equal(wires.length, 1);
		const user = wires[0].messages.find(m => m.role === "user");
		assert.deepEqual(user?.content, [{ type: "text", text: "listen" }, draft.audio]);
		f.input.write("\x1b[A");
		await turn();
		assert.equal(ui.editor.getText(), "listen");
		assert.equal(ui.audioDraft, undefined);
		assert.deepEqual(history, ["listen"]);
		f.mode.clearEditor();
		history.length = 0;
		ui.addMessageToChat(user, { populateHistory: true });
		assert.deepEqual(history, ["listen"]);
		const visible = ui.chatContainer.children.at(-1).render(110).join("\n");
		assert.match(visible, /clip one\.wav/);
		assert.ok(!visible.includes(draft.audio.data.slice(0, 32)));
		await assert.rejects(f.session.prompt("again", { audioDraft: draft }), /already submitted/);
		await f.session.prompt("plain");
		assert.equal(wires.length, 2);
		const users = wires[1].messages.filter(m => m.role === "user");
		assert.equal(users.length, 2);
		assert.deepEqual(users[1].content, [{ type: "text", text: "plain" }]);
	} finally { await f.release(); }
});

test("model selection and cycling detach audio only after a successful switch and preserve prose", async () => {
	const runtime = alphaModelRuntime();
	runtime.getAvailableSnapshot = () => [codex, api];
	runtime.getAvailable = async () => [codex, api];
	const f = await alphaSession({ ...reader, runtime });
	try {
		await f.mode.init();
		await f.session.setModel(codex);
		f.session.setScopedModels([{ model: codex }, { model: api }]);
		const ui = f.internal, submit = ui.defaultEditor.onSubmit, warnings: string[] = [];
		ui.showWarning = (text: string) => warnings.push(text);
		writeFileSync(join(f.root, "clip.wav"), fixtureWav());
		await submit("/audio clip.wav");
		const draft = ui.audioDraft;
		assert.ok(draft.ready);
		await f.session.setModel(codex);
		const auth = runtime.checkAuth;
		runtime.checkAuth = async () => undefined;
		await assert.rejects(f.session.setModel(api), /No API key/);
		runtime.checkAuth = auth;
		assert.equal(ui.audioDraft, draft);
		assert.equal(warnings.length, 0);
		await submit(" /model openai/gpt-6.3-astra");
		assert.equal(f.session.model?.provider, "openai");
		assert.ok(draft.ready.signal.aborted);
		assert.equal(ui.audioDraft, undefined);
		assert.equal(getEventListeners(draft.modelSignal, "abort").length, 0);
		await submit("/audio clip.wav");
		assert.ok(ui.audioDraft?.ready);
		ui.editor.setText("keep this body");
		await ui.cycleModel("forward");
		assert.equal(f.session.model?.provider, "openai-codex");
		assert.equal(ui.editor.getText(), "keep this body");
		assert.equal(ui.audioDraft, undefined);
		assert.equal(warnings.filter(text => text.includes("音频草稿已取消")).length, 2);
		assert.equal(f.session.messages.length, 0);
	} finally { await f.release(); }
});

test("model changes retire drafts in approval and restore pending text before admission", async () => {
	const read = deferred(), start = deferred(), allow = deferred(), finish = deferred();
	const f = await alphaSession({ ...reader, extensions: [(pi: any) => {
		pi.on("tool_call", async () => { read.resolve(); await allow.promise; });
		pi.on("before_agent_start", async () => { start.resolve(); await finish.promise; });
	}] });
	try {
		await f.mode.init();
		await f.session.setModel(api);
		writeFileSync(join(f.root, "clip.wav"), fixtureWav());
		const ui = f.internal, submit = ui.defaultEditor.onSubmit;
		const loading = submit("/audio clip.wav");
		await Promise.race([read.promise, loading]);
		assert.ok(ui.audioDraft);
		await f.session.setModel(codex);
		assert.equal(ui.audioDraft, undefined);
		allow.resolve();
		await loading;
		await submit("/audio clip.wav");
		const pending = submit("preserve on switch");
		await Promise.race([start.promise, pending]);
		assert.ok(ui.audioDraft?.pending);
		await f.session.setModel(api);
		assert.equal(ui.editor.getText(), "preserve on switch");
		assert.equal(ui.audioDraft, undefined);
		finish.resolve();
		await pending;
		assert.equal(f.session.messages.length, 0);
	} finally { allow.resolve(); finish.resolve(); await f.release(); }
});

test("whitespace-preserving editors route slash and shell commands before either attachment", async () => {
	const f = await alphaSession(reader);
	try {
		await f.mode.init();
		await f.session.setModel(api);
		writeFileSync(join(f.root, "clip.wav"), fixtureWav());
		const ui = f.internal, submit = ui.defaultEditor.onSubmit;
		const commands: string[] = [];
		ui.handleCompactCommand = async (args: string) => commands.push(args);
		ui.handleBashCommand = async (cmd: string, excluded: boolean) => commands.push(excluded + ":" + cmd);
		await submit(" /audio clip.wav ");
		const draft = ui.audioDraft;
		assert.ok(draft.ready);
		await submit(" /compact one ");
		await submit(" !echo hello ");
		assert.equal(ui.audioDraft, draft);
		await submit(" /audio-clear");
		assert.equal(getEventListeners(draft.modelSignal, "abort").length, 0);
		const image = ui.imageDraft.begin("sample.png", "clipboard");
		await ui.imageDraft.finish(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=", "base64"));
		await submit(" /compact two");
		await submit("  !!echo bye");
		assert.equal(ui.imageDraft.items.length, 1);
		await submit(" /image-clear ");
		assert.equal(ui.imageDraft.items.length, 0);
		assert.deepEqual(commands, ["one", "false:echo hello", "two", "true:echo bye"]);
		assert.equal(f.session.messages.length, 0);
	} finally { await f.release(); }
});

test("cancel during approval or admission discards the old draft, including concurrent submits", async () => {
	const read = deferred(), start = deferred();
	const allow = deferred(), finish = deferred();
	const f = await alphaSession({ ...reader, extensions: [(pi: any) => {
		pi.on("tool_call", async () => { read.resolve(); await allow.promise; });
		pi.on("before_agent_start", async () => { start.resolve(); await finish.promise; });
	}] });
	try {
		await f.mode.init();
		f.session.agent.state.model = api;
		writeFileSync(join(f.root, "clip.wav"), fixtureWav());
		const ui = f.internal, submit = ui.defaultEditor.onSubmit;
		const loading = submit("/audio clip.wav");
		await Promise.race([read.promise, loading]);
		await submit("/audio-clear");
		allow.resolve();
		await loading;
		assert.equal(ui.audioDraft, undefined);
		await submit("/audio clip.wav");
		assert.ok(ui.audioDraft?.ready);
		const pending = submit("first");
		await Promise.race([start.promise, pending]);
		await submit("second");
		assert.equal(ui.editor.getText(), "second");
		assert.equal(ui.audioDraft.pending, true);
		await submit("/audio-clear");
		f.mode.clearEditor();
		await submit("/audio clip.wav");
		const next = ui.audioDraft.ready;
		finish.resolve();
		await pending;
		assert.equal(ui.audioDraft.ready, next);
		assert.equal(f.session.messages.filter(m => m.role === "user").length, 0);
		f.mode.clearEditor();
		assert.equal(ui.audioDraft, undefined);
		assert.ok(next.signal.aborted);
	} finally { allow.resolve(); finish.resolve(); await f.release(); }
});

test("unavailable reader, incompatible route, non-WAV, intercepted inputs and queues fail closed", async () => {
	const off = await alphaSession();
	try {
		off.session.agent.state.model = api;
		await assert.rejects(off.session.prepareAudioDraft("none", new AbortController().signal), /reader is unavailable/);
	} finally { await off.release(); }
	const f = await alphaSession({ ...reader, extensions: [(pi: any) => {
		pi.on("input", async () => ({ action: "handled" }));
		pi.on("tool_call", async (e: any) => e.input.path === "blocked.wav" ? { block: true, reason: "denied by hook" } : undefined);
	}] });
	try {
		await f.mode.init();
		const prepare = (path: string) => f.session.prepareAudioDraft(path, new AbortController().signal);
		f.session.agent.state.model = ALPHA_MODEL;
		await assert.rejects(prepare("none"), /cannot receive/);
		f.session.agent.state.model = api;
		writeFileSync(join(f.root, "clip.wav"), Buffer.from("fLaC000000000000"));
		await assert.rejects(prepare("clip.wav"), /PCM16 WAV|Unrecognized media/);
		writeFileSync(join(f.root, "blocked.wav"), fixtureWav());
		await assert.rejects(prepare("blocked.wav"), /denied by hook/);
		writeFileSync(join(f.root, "clip.wav"), fixtureWav());
		const audioDraft = await prepare("clip.wav");
		await assert.rejects(f.session.prompt(" !echo test", { audioDraft }), /ordinary idle/);
		await assert.rejects(f.session.prompt("queue", { audioDraft, streamingBehavior: "followUp" }), /ordinary idle/);
		await assert.rejects(f.session.prompt("intercept", { audioDraft }), /extension handled/);
		assert.equal(audioDraft.accepted, false);
		assert.equal(f.session.messages.length, 0);
	} finally { await f.release(); }
});

test("native read denial takes precedence over media access", async () => {
	const f = await alphaSession({ ...reader, settings: { ...reader.settings, executionPermissions: {
		rules: [{ tool: "read_media", decision: "allow" }, { tool: "read", decision: "deny" }],
	} } });
	try {
		await f.mode.init();
		f.session.agent.state.model = codex;
		writeFileSync(join(f.root, "clip.wav"), fixtureWav());
		await assert.rejects(f.session.prepareAudioDraft("clip.wav", new AbortController().signal), /blocked|denied|禁止|拒绝/i);
	} finally { await f.release(); }
});

for (const permissionMode of ["read-only", "sandbox-write"]) test("live MXC audio attachment " + permissionMode, {
	skip: process.platform !== "win32" || process.env.SUPERPI_MXC_LIVE !== "1", timeout: 60000,
}, async () => {
	const f = await alphaSession({ mediaReader: true, settings: { permissionMode, sandboxNetwork: "disabled" } });
	try {
		await f.mode.init();
		f.session.agent.state.model = api;
		writeFileSync(join(f.root, "a.wav"), fixtureWav());
		const draft = await f.session.prepareAudioDraft("a.wav", new AbortController().signal);
		assert.deepEqual(Buffer.from(draft.audio.data, "base64").subarray(44), fixtureWav().subarray(60));
		assert.equal((f.session as any)._workspaceSandbox.diagnostics.ownedArtifacts, 0);
	} finally { await f.release(); }
});
