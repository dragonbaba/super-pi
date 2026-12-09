import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { FooterDataProvider, type GitPaths } from "../packages/coding-agent/src/core/footer-data-provider.ts";
import { isWSL } from "../packages/coding-agent/src/utils/clipboard-image.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

test("a WSL shell without interop variables shares one kernel probe across paste and footer setup", async t => {
	const fixture = createOwnedTaskFixture("wsl-defaults-");
	t.after(() => fixture.cleanup());
	const dotGit = join(fixture.root, ".git");
	const head = join(dotGit, "HEAD");
	fs.mkdirSync(dotGit);
	fs.writeFileSync(head, "ref: refs/heads/main\n");
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { value: "linux" });
	t.after(() => Object.defineProperty(process, "platform", platform));
	for (const name of ["WSLENV", "WSL_INTEROP", "WSL_DISTRO_NAME"]) {
		const before = process.env[name];
		delete process.env[name];
		t.after(() => { if (before !== undefined) process.env[name] = before; });
	}
	const read = fs.readFileSync;
	let probes = 0;
	const mocked = t.mock.method(fs, "readFileSync", ((file, options) => {
		if (file === "/proc/version") {
			probes++;
			return "Linux version 6.6 microsoft-standard-WSL2";
		}
		return read(file, options);
	}) as typeof read);
	syncBuiltinESMExports();
	t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
	assert.equal(isWSL({ WSL_INTEROP: "/run/fixture" }), true);
	assert.equal(probes, 0);
	const { KEYBINDINGS } = await import("../packages/coding-agent/src/core/keybindings.ts");
	assert.deepEqual(KEYBINDINGS["app.clipboard.pasteImage"].defaultKeys, ["ctrl+v", "alt+v"]);
	assert.equal(KEYBINDINGS["app.message.followUp"].defaultKeys, "alt+enter");
	for (let i = 0; i < 50; i++) assert.equal(isWSL({}), true);

	const footer = new FooterDataProvider(fixture.root);
	try {
		const watcher = footer as unknown as { gitPaths: GitPaths; setupGitWatcher(): void; headWatchFilePath: string | null };
		watcher.gitPaths.repoDir = "/mnt/c/fixture";
		watcher.setupGitWatcher();
		assert.equal(watcher.headWatchFilePath, head);
		watcher.gitPaths.repoDir = "/home/fixture";
		watcher.setupGitWatcher();
		assert.equal(watcher.headWatchFilePath, null);
		assert.equal(probes, 1);
	} finally {
		footer.dispose();
	}
});
