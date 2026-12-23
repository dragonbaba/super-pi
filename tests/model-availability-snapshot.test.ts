import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InMemoryCredentialStore } from "@super-pi/ai";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { modelSelection } from "../packages/coding-agent/src/core/swarm/models.ts";

const provider = "github-copilot";

async function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "available-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const credentials = new InMemoryCredentialStore();
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	t.after(() => runtime.dispose());
	const base = runtime["builtins"].get(provider)!;
	const [first, second, third] = base.getModels();
	let catalog = [first, second, third];
	base.getModels = () => catalog;
	base.refreshModels = undefined;
	const allow = (...availableModelIds: string[]) => credentials.modify(provider, async () => ({
		type: "oauth", access: "fixture", refresh: "fixture", expires: 0, availableModelIds,
	}));
	await allow(first.id);
	await runtime.refresh({ allowNetwork: false });
	function check(...expected: typeof catalog) {
		const swarm = modelSelection(dir, first, runtime, () => {});
		for (const list of [runtime.getAvailableSnapshot(), swarm.allModels]) {
			const actual = list.filter(model => model.provider === provider);
			assert.deepEqual(actual.map(m => m.id), expected.map(m => m.id));
			for (let i = 0; i < expected.length; i++) assert.equal(actual[i], expected[i]);
		}
	}
	check(first);
	return { runtime, first, second, third, allow, check, credentials, publishOnRefresh(controller: AbortController, models: typeof catalog) {
		base.refreshModels = async context => {
			base.refreshModels = undefined;
			await context.publish({ update: () => { catalog = models; } });
			controller.abort();
		};
	} };
}

test("scoped refresh, login and immediate extension registration preserve unrelated account filtering", async t => {
	const { runtime, first, check, credentials } = await fixture(t);
	const read = t.mock.method(credentials, "read");
	await runtime.refresh({ providers: ["openai"], allowNetwork: false });
	check(first);
	await runtime.setRuntimeApiKey("openai", "fixture");
	check(first);
	assert.equal(read.mock.calls.some(call => call.arguments[0] === provider), false);
	runtime.registerProvider("openai", { apiKey: "fixture" });
	check(first);
});

test("global network catalog discovery keeps account filtering without extra authentication", async t => {
	const { runtime, first, check, credentials } = await fixture(t);
	await runtime.setRuntimeApiKey("openai", "fixture");
	const base = runtime["builtins"].get("openai")!;
	const added = { ...base.getModels()[0], id: "new-fixture" };
	const read = t.mock.method(credentials, "read");
	t.mock.method(runtime["models"], "refresh", async () => {
		base.getModels = () => [added];
		return { aborted: false, errors: new Map() };
	});
	await runtime.refresh({ allowNetwork: true });
	check(first);
	assert.ok(runtime.getAvailableSnapshot().includes(added));
	assert.equal(read.mock.callCount(), 0);
});

test("a late scoped check cannot restore an older account selection", async t => {
	const { runtime, first, second, allow, check } = await fixture(t);
	const models = runtime["models"];
	const getAvailable = models.getAvailable.bind(models);
	let signalStart!: () => void, release!: () => void;
	const started = new Promise<void>(resolve => { signalStart = resolve; });
	const wait = new Promise<void>(resolve => { release = resolve; });
	t.mock.method(models, "getAvailable", async () => {
		signalStart();
		await wait;
		return [first];
	}, { times: 1 });
	const refresh = () => runtime.refresh({ providers: [provider], allowNetwork: false });
	const pending = refresh();
	await started;
	await allow(second.id);
	await refresh();
	release();
	await pending;
	check(second);
	assert.deepEqual(await getAvailable(provider), [second]);
});

for (const scoped of [true, false]) test("cancel after catalog publication keeps only current eligible definitions, scoped=" + scoped, async t => {
	const { runtime, first, second, third, check, allow, publishOnRefresh } = await fixture(t);
	await allow(first.id, second.id);
	await runtime.refresh({ providers: [provider], allowNetwork: false });
	check(first, second);
	const revised = { ...first, name: "revised" };
	const controller = new AbortController();
	publishOnRefresh(controller, [revised, third]);
	const result = await runtime.refresh({ providers: scoped ? [provider] : undefined, allowNetwork: false, signal: controller.signal });
	assert.equal(result.aborted, true);
	check(revised);
	await allow(third.id);
	await runtime.refresh({ providers: [provider], allowNetwork: false });
	check(third);
});
