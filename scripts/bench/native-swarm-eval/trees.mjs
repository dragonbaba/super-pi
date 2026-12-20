import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const protocol = readFileSync(join(root, "docs/native-swarm-evaluation.md"), "utf8").replaceAll("\r\n", "\n");
const hashes = /[0-9a-f]{40}/g;
function row(prefix) {
	const lines = protocol.split("\n").filter(line => line.startsWith("| " + prefix + " | "));
	assert.equal(lines.length, 3, "missing or ambiguous row " + prefix);
	return lines;
}

// Read the public fields only. Never copy the evaluation document to a participant.
export function scenario(id) {
	assert.match(id, /^S[1-5]$/);
	const h = id === "S5" ? "H2" : "H1";
	const base = protocol.split("\n").find(line => line.startsWith("| " + h + " | "));
	const [input, inputTree] = base.match(hashes);
	const [control, question] = row(id);
	const [fix, controlTree] = control.match(hashes);
	const files = Number(control.split("|").at(-2));
	const preface = protocol.split("### 公共前言\n\n> ")[1].split("\n")[0];
	const prompt = preface + "\n\n" + question.split("|")[2].trim() + "\n";
	return { id, input, inputTree, fix, controlTree, files, prompt, promptHash: digest(prompt) };
}

export function scratch() {
	const parent = join(root, ".task-tmp");
	mkdirSync(parent, { recursive: true });
	assert.ok(!lstatSync(parent).isSymbolicLink());
	const dir = mkdtempSync(join(realpathSync.native(parent), "swarm-grade-"));
	const identity = lstatSync(dir, { bigint: true });
	return { dir, dispose() {
		const now = lstatSync(dir, { bigint: true });
		assert.ok(!now.isSymbolicLink() && now.ino === identity.ino && now.dev === identity.dev && realpathSync.native(dir) === dir);
		rmSync(dir, { recursive: true, force: false, maxRetries: 3 });
	} };
}

// Build the environment before spawning. Git must not inherit another work tree or index.
export function childEnvironment(dir, omitted = []) {
	const env = Object.create(null);
	for (const key of Object.keys(process.env)) {
		const name = process.platform === "win32" ? key.toUpperCase() : key;
		if (name.startsWith("GIT_") || name === "TEMP" || name === "TMP" || name === "TMPDIR" || omitted.includes(name)) continue;
		env[key] = process.env[key];
	}
	return Object.assign(env, { TMP: dir, TEMP: dir, TMPDIR: dir });
}

export function historical(dir) {
	const gitDir = join(dir, "objects.git");
	const env = childEnvironment(dir);
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
	const git = (args, input) => execFileSync("git", args, { cwd: root, env, input, windowsHide: true, maxBuffer: 32 << 20 });
	const value = (...args) => git(args).toString().trim();
	const objects = value("rev-parse", "--path-format=absolute", "--git-path", "objects");
	git(["init", "--template=", "--bare", "--quiet", gitDir]);
	// The tree is the input. Do not let Windows checkout attributes rewrite script bytes.
	mkdirSync(join(gitDir, "info"), { recursive: true });
	writeFileSync(join(gitDir, "info/attributes"), "* -text -eol -filter -ident\n");
	// The index outlives both disposable exports. Never point its work tree at a copy that may have been released.
	Object.assign(env, { GIT_DIR: gitDir, GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(dir, "index"), GIT_OBJECT_DIRECTORY: join(gitDir, "objects"),
		GIT_ALTERNATE_OBJECT_DIRECTORIES: objects, GIT_NO_REPLACE_OBJECTS: "1" });
	return {
		read: (commit, file) => git(["show", commit + ":" + file]),
		controlPatch: task => git(["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", task.fix + "^", task.fix,
			"--", "packages", ":(exclude,glob)packages/**/*.md"]),
		checkout(task, dest, fixed, candidate) {
			for (const sha of [task.input, task.fix]) assert.equal(value("cat-file", "-t", sha), "commit");
			assert.equal(value("rev-parse", task.input + "^{tree}"), task.inputTree);
			mkdirSync(dest);
			git(["read-tree", task.input]);
			if (fixed || candidate) {
				assert.ok(!(fixed && candidate));
				const patch = fixed ? this.controlPatch(task) : candidate.patch;
				git(["apply", "--cached", "--check"], patch);
				git(["apply", "--cached"], patch);
			}
			const tree = value("write-tree");
			const files = git(["diff", "--name-only", "--no-renames", "-z", task.input, tree]).toString().split("\0");
			files.pop();
			if (candidate) {
				assert.ok(files.length, "empty candidate");
				for (const path of files) {
					assert.ok(path.startsWith("packages/") && !/(?:^|\/)(?:\.git[^/]*|node_modules|package(?:-lock)?\.json|tsconfig[^/]*\.json)(?:\/|$)/i.test(path),
						"only production changes in packages/ are graded");
				}
				candidate.files = files;
			} else {
				assert.equal(tree, fixed ? task.controlTree : task.inputTree);
				assert.equal(files.length, fixed ? task.files : 0);
			}
			const listing = git(["ls-files", "--stage", "-z"]).toString().split("\0");
			for (const entry of listing) if (entry) assert.match(entry, /^100(?:644|755) [a-f0-9]{40} 0\t/);
			git(["-c", "checkout.workers=4", "checkout-index", "--all", "--prefix=" + resolve(dest) + sep]);
			// Verify actual bytes, including case collisions and any checkout filters.
			for (const entry of listing) if (entry) {
				const content = readFileSync(join(dest, entry.slice(entry.indexOf("\t") + 1)));
				assert.equal(createHash("sha1").update("blob " + content.length + "\0").update(content).digest("hex"), entry.slice(7, 47), entry);
			}
			return tree;
		},
	};
}

// An export is staging material. Transfer only source/ and prompt.txt to an isolated runner.
export function exportQuestion(id) {
	const task = scenario(id);
	const out = scratch(), temp = scratch();
	try {
		historical(temp.dir).checkout(task, join(out.dir, "source"), false);
		writeFileSync(join(out.dir, "prompt.txt"), task.prompt, { flag: "wx" });
		return out;
	} catch (e) {
		out.dispose();
		throw e;
	} finally { temp.dispose(); }
}
