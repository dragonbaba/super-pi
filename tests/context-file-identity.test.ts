import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { DefaultResourceLoader, loadProjectContextFiles } from "../packages/coding-agent/src/core/resource-loader.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { buildSystemPromptComposition } from "../packages/coding-agent/src/core/system-prompt.ts";
import { removeOwnedFixture } from "./helpers/owned-fixture-cleanup.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "sp-context-"));
	t.after(() => removeOwnedFixture(root));
	const project = join(root, "Demo");
	const cwd = join(project, "child");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	const local = (files: { path: string; content: string }[]) => files.filter(file => file.path.startsWith(root + sep));
	return { root, project, cwd, agentDir, local };
}

function linkFile(t: TestContext, source: string, alias: string) {
	try {
		symlinkSync(source, alias, "file");
		return true;
	} catch (error) {
		if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		t.skip("file symlink privilege unavailable");
		return false;
	}
}

test("global context keeps its display path and priority through a directory alias and reload", async t => {
	const { root, project, cwd, agentDir, local } = fixture(t);
	symlinkSync(project, agentDir, process.platform === "win32" ? "junction" : "dir");
	writeFileSync(join(root, "CLAUDE.md"), "outer fixture");
	writeFileSync(join(cwd, "AGENTS.override.md"), "child fixture");
	writeFileSync(join(cwd, "AGENTS.md"), "ignored");
	const loader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager: SettingsManager.inMemory(),
		noExtensions: true, noThemes: true, noSkills: true, noPromptTemplates: true,
	});
	try {
		for (const content of ["global fixture", "updated fixture"]) {
			writeFileSync(join(project, "AGENTS.md"), content);
			await loader.reload();
			const contextFiles = local(loader.getAgentsFiles().agentsFiles);
			assert.deepEqual(contextFiles, [
				{ path: join(agentDir, "AGENTS.md"), content },
				{ path: join(root, "CLAUDE.md"), content: "outer fixture" },
				{ path: join(cwd, "AGENTS.override.md"), content: "child fixture" },
			]);
			const prompt = buildSystemPromptComposition({ cwd, contextFiles });
			assert.equal(prompt.dynamicSources.contextFileCount, 3);
			assert.equal(prompt.text.split(content).length, 2);
		}
	} finally {
		const runtime = loader.getExtensions().runtime;
		await runtime.nativeFiles?.dispose();
		await runtime.nativeTasks?.dispose();
		await runtime.disposeProviderOwners();
		runtime.invalidate();
	}
});

test("case aliases collapse only when the filesystem treats them as one directory", t => {
	const { root, project, cwd, local } = fixture(t);
	const agentDir = join(root, "demo");
	const distinct = !existsSync(agentDir);
	if (distinct) mkdirSync(agentDir);
	writeFileSync(join(project, "AGENTS.md"), "same bytes");
	writeFileSync(join(agentDir, "AGENTS.md"), "same bytes");
	const files = local(loadProjectContextFiles({ cwd, agentDir }));
	const paths = [join(agentDir, "AGENTS.md")];
	if (distinct) paths.push(join(project, "AGENTS.md"));
	assert.deepEqual(files.map(file => file.path), paths);
});

test("nearest ancestor alias wins unless the same file was already global", t => {
	const { project, cwd, agentDir, local } = fixture(t);
	const file = join(project, "AGENTS.md");
	const alias = join(cwd, "CLAUDE.md");
	writeFileSync(file, "shared");
	if (!linkFile(t, file, alias)) return;
	assert.deepEqual(local(loadProjectContextFiles({ cwd, agentDir })), [{ path: alias, content: "shared" }]);
	assert.deepEqual(local(loadProjectContextFiles({ cwd, agentDir: project })), [{ path: file, content: "shared" }]);
});

test("nested worktrees shadow the main entry by location even when either file is a symlink", t => {
	const { root, project, cwd, agentDir, local } = fixture(t);
	const gitDir = join(project, ".git", "worktrees", "child");
	mkdirSync(gitDir, { recursive: true });
	writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/child\n");
	writeFileSync(join(gitDir, "commondir"), "../..\n");
	writeFileSync(join(cwd, ".git"), "gitdir: " + gitDir + "\n");
	const main = join(project, "AGENTS.md");
	const child = join(cwd, "AGENTS.md");
	const shared = join(root, "shared.md");
	writeFileSync(main, "main");
	if (!linkFile(t, main, child)) return;
	assert.deepEqual(local(loadProjectContextFiles({ cwd, agentDir })), [{ path: child, content: "main" }]);
	unlinkSync(child);
	unlinkSync(main);
	writeFileSync(shared, "shared");
	symlinkSync(shared, main, "file");
	writeFileSync(child, "child");
	assert.deepEqual(local(loadProjectContextFiles({ cwd, agentDir })), [{ path: child, content: "child" }]);
	unlinkSync(child);
	assert.deepEqual(local(loadProjectContextFiles({ cwd, agentDir })), [{ path: main, content: "shared" }]);
});
