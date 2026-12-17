import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, realpath, mkdir, writeFile, readFile, lstat, rm, rename, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import fsSync from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { runFileMutationRequest } from '../packages/coding-agent/src/core/sandbox/mxc-file-mutation-worker.mjs';
import { capturePathIdentity } from '../packages/coding-agent/src/core/files/file-tree-core.mjs';
import { FileWorkerManifest, readFileWorkerManifest, readFileParentManifest, writeFileParentManifest } from '../packages/coding-agent/src/core/files/file-worker-plan.mjs';
import { createOwnedManifestFile } from '../packages/coding-agent/src/core/files/file-manifest-artifact.mjs';
import { mutationRequestHash } from '../packages/coding-agent/src/core/files/file-invocation.ts';
import { FILE_MUTATION_TEXT_BYTES, FILE_RPC_REQUEST_BYTES, FILE_RPC_REPLY_BYTES } from '../packages/coding-agent/src/core/files/file-operation-limits.mjs';

async function fixture(t, operations, operation = 'file_batch') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worker-v3-'))); t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace'), exchange = join(root, 'exchange'); await mkdir(workspace); await mkdir(exchange);
  const identity = await capturePathIdentity(workspace), id = randomUUID().replaceAll('-', '');
  const items = [];
  for (const item of operations) items.push({ ...item, workspaceIndex: 0,
    ...(item.destination ? { destinationWorkspaceIndex: 0 } : {}), inputHash: mutationRequestHash(item.operation, item) });
  const request = { version: 3, rpc: 'file-mutation-v3', id, callId: 'worker-only-fixture', operation, mode: 'sandbox-write',
    workspaces: [workspace], workspaceIdentities: [identity.device + ':' + identity.inode], exchange, generation: 3,
    requestHash: 'c'.repeat(64), maxWriteBytes: FILE_MUTATION_TEXT_BYTES, itemCount: items.length, start: 0, items };
  const owned = []; for (let index = 0; index < items.length; index++) owned.push({ owned: await createOwnedManifestFile(exchange, `${id}-${index}.manifest`) });
  async function rpc(phase, start, selectedItems, prepared, other = {}) {
    const body = { ...request, phase, start, items: selectedItems, control: { prepared, ...other } }, wire = JSON.stringify(body);
    assert(Buffer.byteLength(wire) <= FILE_RPC_REQUEST_BYTES);
    const serialized = await runFileMutationRequest(body, wire); assert(Buffer.byteLength(serialized) <= FILE_RPC_REPLY_BYTES);
    const reply = JSON.parse(serialized); assert.equal(reply.wireHash, createHash('sha256').update(wire).digest('hex')); return reply;
  }
  async function prepare() { const reply = await rpc('prepare', 0, items, owned); assert(reply.ok, JSON.stringify(reply)); return reply.items; }
  async function validate(prepared) {
    const reply = await rpc('validate', 0, items, prepared.map(entry => ({ manifest: entry.manifest })));
    assert(reply.ok, JSON.stringify(reply)); return reply.items;
  }
  async function execute(index, prepared, validated, extra = {}, selected = items[index]) {
    const reply = await rpc('execute', index, [selected], [{ manifest: prepared[index].manifest, validated: validated[index].validated, ...extra }],
      { readyHash: 'a'.repeat(64), intentId: '12345678' });
    assert(reply.ok, JSON.stringify(reply)); return reply.items[0].receipt;
  }
  return { root, workspace, exchange, request, items, prepare, validate, execute, rpc };
}

for (const invalid of ['name', 'parent', 'duplicate', 'missing', 'count']) test(`worker protected manifest rejects ${invalid} exclusions and releases reader state`, async t => {
  const f = await fixture(t, [{ operation: 'delete', path: 'source', recursive: true }]);
  await mkdir(join(f.workspace, 'source/.git'), { recursive: true });
  const prepared = await f.prepare();
  const rows = (await readFile(join(f.exchange, prepared[0].manifest.name), 'utf8')).trim().split('\n').map(JSON.parse);
  const excluded = rows.find(row => row.kind === 'protected'); assert(excluded);
  if (invalid === 'name') excluded.name = '../ordinary';
  else if (invalid === 'parent') excluded.parent = rows[0].tree.entries;
  else if (invalid === 'duplicate') { rows.push({ ...excluded }); rows[0].tree.protectedEntries++; }
  else if (invalid === 'missing') rows.splice(rows.indexOf(excluded), 1);
  else rows[0].tree.protectedEntries++;
  const reader = new FileWorkerManifest(f.request, f.items[0], 0);
  try { assert.throws(() => { for (let index = 0; index < rows.length; index++) reader.onManifestRecord(rows[index], index); reader.finish(); }, /FILE_WORKER_PLAN/); }
  finally { reader.dispose(); }
  assert.equal(reader.entries.length, 0); assert.equal(reader.protectedEntries, undefined); assert.equal(reader.protectedParents, undefined);
  const next = await readFileWorkerManifest(f.request, f.items[0], 0, prepared[0].manifest);
  assert.equal(next.tree.protectedEntries.length, 1);
});

for (const phase of ['validate', 'execute']) test(`worker parent retargeting is invocation-fatal during ${phase}`, async t => {
  const f = await fixture(t, [{ operation: 'copy', path: 'original/source', destination: 'copied' }]);
  for (const parent of ['original', 'replacement']) { await mkdir(join(f.workspace, parent)); await writeFile(join(f.workspace, parent, 'source'), 'same content'); }
  const prepared = await f.prepare(), validated = phase === 'execute' ? await f.validate(prepared) : undefined;
  await rename(join(f.workspace, 'original'), join(f.workspace, 'retained'));
  await symlink(join(f.workspace, 'replacement'), join(f.workspace, 'original'), process.platform === 'win32' ? 'junction' : 'dir');
  if (phase === 'validate') await assert.rejects(f.validate(prepared), /STALE_STATE/);
  else { const receipt = await f.execute(0, prepared, validated); assert.equal(receipt.status, 'failed_no_change'); assert.equal(receipt.stopInvocation, true, JSON.stringify(receipt)); }
  await assert.rejects(lstat(join(f.workspace, 'copied')), { code: 'ENOENT' });
  for (const parent of ['retained', 'replacement']) assert.equal(await readFile(join(f.workspace, parent, 'source'), 'utf8'), 'same content');
});

for (const phase of ['validate', 'execute']) for (const replacement of ['dangling-link', 'missing']) test(`worker distinguishes ${replacement} from ordinary missing content during ${phase}`, async t => {
  const f = await fixture(t, [{ operation: 'copy', path: 'source', destination: 'copied' }]);
  const source = join(f.workspace, 'source'); await writeFile(source, 'original');
  const prepared = await f.prepare(), validated = phase === 'execute' ? await f.validate(prepared) : undefined;
  await unlink(source); if (replacement === 'dangling-link') await symlink(join(f.workspace, 'absent-target'), source, 'file');
  if (phase === 'validate') {
    if (replacement === 'dangling-link') await assert.rejects(f.validate(prepared), /STALE_STATE/);
    else { const refused = await f.validate(prepared); assert.match(refused[0].error, /ENOENT/); assert.equal(refused[0].noEffects, true); }
  } else {
    const receipt = await f.execute(0, prepared, validated); assert.equal(receipt.status, 'failed_no_change');
    assert.equal(receipt.stopInvocation === true, replacement === 'dangling-link', JSON.stringify(receipt));
  }
  await assert.rejects(lstat(join(f.workspace, 'copied')), { code: 'ENOENT' });
});

for (const replacement of ['dangling-link', 'missing']) test(`worker hash-open classifies ${replacement} after identity validation`, async t => {
  const f = await fixture(t, [{ operation: 'copy', path: 'source', destination: 'target', overwrite: true }]);
  const source = join(f.workspace, 'source'), target = join(f.workspace, 'target'); await writeFile(source, 'source'); await writeFile(target, 'original');
  const prepared = await f.prepare(), originalOpen = fsPromises.open; let injected = false;
  t.mock.method(fsPromises, 'open', async (path, ...args) => {
    if (!injected && path === source) { injected = true; await unlink(target); if (replacement === 'dangling-link') await symlink(join(f.workspace, 'absent-target'), target, 'file'); }
    return originalOpen(path, ...args);
  }); syncBuiltinESMExports();
  try {
    if (replacement === 'dangling-link') await assert.rejects(f.validate(prepared), /STALE_STATE/);
    else { const rows = await f.validate(prepared); assert.match(rows[0].error, /ENOENT/); assert.equal(rows[0].noEffects, true); }
    assert.equal(injected, true); assert.equal(await readFile(source, 'utf8'), 'source');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

for (const operation of ['write', 'edit']) for (const replacement of ['dangling-link', 'missing']) test(`worker ${operation} publication-open preserves ${replacement} provenance`, async t => {
  const input = { operation, path: 'target', snapshot: createHash('sha256').update('original').digest('hex'), ...(operation === 'write' ? { mode: 'overwrite', content: 'next' } : { edits: [{ oldText: 'original', newText: 'next' }] }) };
  const f = await fixture(t, [input]), target = join(f.workspace, 'target'); await writeFile(target, 'original');
  const prepared = await f.prepare(), validated = await f.validate(prepared), originalOpen = fsSync.openSync; let injected = false;
  t.mock.method(fsSync, 'openSync', (path, ...args) => {
    if (!injected && path === target && args[0] === 'r') { injected = true; fsSync.unlinkSync(target); if (replacement === 'dangling-link') fsSync.symlinkSync(join(f.workspace, 'absent-target'), target, 'file'); }
    return originalOpen(path, ...args);
  });
  try {
    const receipt = await f.execute(0, prepared, validated); assert.equal(injected, true); assert.equal(receipt.status, 'failed_no_change');
    assert.equal(receipt.stopInvocation === true, replacement === 'dangling-link', JSON.stringify(receipt));
  } finally { t.mock.restoreAll(); }
});

for (const replacement of ['dangling-link', 'missing']) test(`worker hash-open classifies higher ${replacement} ancestor`, async t => {
  const f = await fixture(t, [{ operation: 'copy', path: 'source', destination: 'original/inner/target', overwrite: true }]);
  const source = join(f.workspace, 'source'), ancestor = join(f.workspace, 'original'); await mkdir(join(ancestor, 'inner'), { recursive: true });
  await writeFile(source, 'source'); await writeFile(join(ancestor, 'inner/target'), 'original');
  const prepared = await f.prepare(), originalOpen = fsPromises.open; let injected = false;
  t.mock.method(fsPromises, 'open', async (path, ...args) => {
    if (!injected && path === source) { injected = true; await rename(ancestor, join(f.workspace, 'retained')); if (replacement === 'dangling-link') await symlink(join(f.workspace, 'absent-target'), ancestor, process.platform === 'win32' ? 'junction' : 'dir'); }
    return originalOpen(path, ...args);
  }); syncBuiltinESMExports();
  try {
    if (replacement === 'dangling-link') await assert.rejects(f.validate(prepared), /STALE_STATE/);
    else { const rows = await f.validate(prepared); assert.match(rows[0].error, /ENOENT/); assert.equal(rows[0].noEffects, true); }
    assert.equal(injected, true); assert.equal(await readFile(join(f.workspace, 'retained/inner/target'), 'utf8'), 'original');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('worker assigned workspace paths and owned artifact names remain invocation protocol failures', async t => {
  const outside = await fixture(t, [{ operation: 'delete', path: '../outside' }]);
  await assert.rejects(outside.prepare(), /FILE_WORKSPACE_PATH/);
  const escaped = await fixture(t, [{ operation: 'copy', path: 'original/inner/source', destination: 'target' }]);
  const external = join(escaped.root, 'external'); await mkdir(join(external, 'inner'), { recursive: true }); await writeFile(join(external, 'inner/source'), 'kept');
  await symlink(external, join(escaped.workspace, 'original'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(escaped.prepare(), /FILE_WORKSPACE_PATH/);
  assert.equal(await readFile(join(external, 'inner/source'), 'utf8'), 'kept');
  const owned = await fixture(t, [{ operation: 'write', mode: 'create', path: 'target', content: 'new' }]);
  const info = await lstat(join(owned.exchange, owned.request.id + '-0.manifest'), { bigint: true });
  const reply = await owned.rpc('prepare', 0, owned.items, [{ owned: { name: owned.request.id + '-99.manifest', device: String(info.dev), inode: String(info.ino) } }]);
  assert.equal(reply.ok, false); assert.equal(reply.noEffects, true); assert.match(reply.error, /FILE_MANIFEST_INVALID/);
});

test('worker refuses a changed host-owned preparation artifact as a protocol failure', async t => {
  const f = await fixture(t, [{ operation: 'write', mode: 'create', path: 'first', content: 'kept' }]);
  await writeFile(join(f.exchange, f.request.id + '-0.manifest'), 'foreign bytes');
  await assert.rejects(f.prepare(), /FILE_MANIFEST_INVALID/);
  await assert.rejects(lstat(join(f.workspace, 'first')), { code: 'ENOENT' });
});

test('worker-only v3 preparation is read-only and recursive copy preserves every prepared file', async t => {
  const f = await fixture(t, [{ operation: 'copy', path: 'source', destination: 'copied' }], 'copy');
  await mkdir(join(f.workspace, 'source')); await mkdir(join(f.workspace, 'source/nested'));
  await writeFile(join(f.workspace, 'source/nested/file'), Buffer.alloc(90003, 0x89));
  const prepared = await f.prepare(); await assert.rejects(lstat(join(f.workspace, 'copied')), { code: 'ENOENT' });
  const validated = await f.validate(prepared), receipt = await f.execute(0, prepared, validated);
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt)); assert.equal(receipt.files, 1);
  assert.deepEqual(await readFile(join(f.workspace, 'copied/nested/file')), await readFile(join(f.workspace, 'source/nested/file')));
  assert.equal(receipt.snapshot, undefined, 'copy does not invent a native read version');
});

for (const failure of ['writeFile', 'stat', 'close']) test(`worker-only v3 exclusive creation retains post-open ${failure} failures without a successor`, async t => {
  const f = await fixture(t, [{ operation: 'write', mode: 'create', path: 'created', content: 'complete content' }]);
  const prepared = await f.prepare(), validated = await f.validate(prepared), target = join(f.workspace, 'created');
  const effects = await createOwnedManifestFile(f.exchange, `${f.request.id}-1.manifest`), originalOpen = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (path, ...args) => {
    const handle = await originalOpen(path, ...args);
    if (path === target && args[0] === 'wx') {
      const original = handle[failure].bind(handle);
      t.mock.method(handle, failure, async (...values) => {
        if (failure === 'writeFile') await original('partial');
        if (failure === 'close') await original(...values);
        throw Object.assign(new Error(`injected post-open ${failure}`), { code: 'EIO' });
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const receipt = await f.execute(0, prepared, validated, { effects });
  assert.equal(receipt.status, 'partial', JSON.stringify(receipt)); assert.equal(receipt.stateChanged, true);
  assert.equal(receipt.requiresVerification, true); assert.equal(receipt.snapshot, undefined); assert.equal(receipt.sha256, undefined);
  assert.equal((await lstat(target)).isFile(), true);
  if (failure === 'writeFile') assert.equal(await readFile(target, 'utf8'), 'partial');
});

test('worker-only binary overwrite streams through the existing MXC publication owner', async t => {
  const f = await fixture(t, [{ operation: 'copy', path: 'source', destination: 'target', overwrite: true }], 'copy');
  const content = Buffer.alloc(3 * 1024 * 1024 + 7, 0x8d); await writeFile(join(f.workspace, 'source'), content); await writeFile(join(f.workspace, 'target'), 'old');
  const prepared = await f.prepare(); assert.equal(await readFile(join(f.workspace, 'target'), 'utf8'), 'old');
  const validated = await f.validate(prepared), receipt = await f.execute(0, prepared, validated);
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt)); assert.equal(receipt.commit.outcome, 'committed');
  assert.equal(receipt.sha256, createHash('sha256').update(content).digest('hex')); assert.deepEqual(await readFile(join(f.workspace, 'target')), content);
});

test('worker-only creation shares deep parent identities through temporary byte-bounded artifacts', async t => {
  const deep = 'new/' + 'p/'.repeat(40) + 'shared';
  const f = await fixture(t, [
    { operation: 'write', mode: 'create', path: deep + '/first', content: 'first' },
    { operation: 'write', mode: 'create', path: deep + '/second', content: 'second' },
  ]);
  const prepared = await f.prepare(), validated = await f.validate(prepared);
  await assert.rejects(lstat(join(f.workspace, 'new')), { code: 'ENOENT' });
  const effects0 = await createOwnedManifestFile(f.exchange, `${f.request.id}-2.manifest`);
  const first = await f.execute(0, prepared, validated, { effects: effects0 }); assert.equal(first.status, 'succeeded', JSON.stringify(first));
  const firstPlan = await readFileWorkerManifest(f.request, f.items[0], 0, prepared[0].manifest);
  const parents = await readFileParentManifest(f.request, 0, firstPlan.creation, 'created', first.createdParents);
  assert.equal(parents.created.length, 42); assert(first.createdParents.bytes > 4096);
  const shared = new Map(); for (const parent of parents.created) shared.set(parent.path.toLowerCase(), parent.identity);
  // Use the same key convention as the shared creation owner on every platform.
  if (process.platform !== 'win32') { shared.clear(); for (const parent of parents.created) shared.set(parent.path, parent.identity); }
  const secondPlan = await readFileWorkerManifest(f.request, f.items[1], 1, prepared[1].manifest);
  const sharedOwned = await createOwnedManifestFile(f.exchange, `${f.request.id}-5.manifest`);
  const sharedArtifact = await writeFileParentManifest(f.request, 1, secondPlan.creation, sharedOwned, 'shared', shared);
  const effects1 = await createOwnedManifestFile(f.exchange, `${f.request.id}-3.manifest`);
  const second = await f.execute(1, prepared, validated, { shared: sharedArtifact, effects: effects1 });
  assert.equal(second.status, 'succeeded', JSON.stringify(second)); assert.equal(second.creation.createdDirectoryCount, 0);
  assert.equal(await readFile(join(f.workspace, deep, 'first'), 'utf8'), 'first');
  assert.equal(await readFile(join(f.workspace, deep, 'second'), 'utf8'), 'second');
});

test('worker scalar copy and directory move create missing parents, with existing-parent controls', async t => {
  for (const scenario of [{ operation: 'copy', directory: false, parent: 'new', depth: 1 }, { operation: 'move', directory: true, parent: 'many/deep/parents', depth: 3 }]) {
    const f = await fixture(t, [{ operation: scenario.operation, path: 'source', destination: `${scenario.parent}/target` }], scenario.operation);
    if (scenario.directory) { await mkdir(join(f.workspace, 'source')); await writeFile(join(f.workspace, 'source/payload'), 'kept'); } else await writeFile(join(f.workspace, 'source'), 'kept');
    const prepared = await f.prepare(), validated = await f.validate(prepared);
    const effects = await createOwnedManifestFile(f.exchange, `${f.request.id}-1.manifest`);
    const result = await f.execute(0, prepared, validated, { effects });
    assert.equal(result.status, 'succeeded', JSON.stringify(result)); assert.equal(result.creation.createdDirectoryCount, scenario.depth);
    assert.equal(await readFile(join(f.workspace, scenario.parent, 'target', ...(scenario.directory ? ['payload'] : [])), 'utf8'), 'kept');
    const control = await fixture(t, [{ operation: scenario.operation, path: 'source', destination: 'existing/target' }], scenario.operation);
    await writeFile(join(control.workspace, 'source'), 'control'); await mkdir(join(control.workspace, 'existing'));
    const cp = await control.prepare(), cv = await control.validate(cp), receipt = await control.execute(0, cp, cv);
    assert.equal(receipt.status, 'succeeded'); assert.equal(receipt.creation, undefined);
  }
});
test('worker missing parents outside the assigned workspace refuse equally for write, copy and move', async t => {
  for (const operation of ['write', 'copy', 'move']) {
    const f = await fixture(t, [{ operation, path: operation === 'write' ? '../outside/new/file' : 'source', ...(operation === 'write' ? { content: 'kept', mode: 'create' } : { destination: '../outside/new/file' }) }], operation);
    await writeFile(join(f.workspace, 'source'), 'kept');
    await assert.rejects(f.prepare(), /FILE_WORKSPACE_PATH|workspace/i);
    await assert.rejects(lstat(join(f.root, 'outside')), { code: 'ENOENT' });
  }
});
for (const operation of ['move', 'delete']) test(`worker-only recursive ${operation} validates complete nested coverage`, async t => {
  const input = { operation, path: 'source', ...(operation === 'move' ? { destination: 'target' } : { recursive: true }) };
  const f = await fixture(t, [input], operation);
  await mkdir(join(f.workspace, 'source/nested'), { recursive: true }); await writeFile(join(f.workspace, 'source/nested/file'), 'original');
  const prepared = await f.prepare(), validated = await f.validate(prepared), receipt = await f.execute(0, prepared, validated);
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt)); assert.equal(receipt.files, 1); assert.equal(receipt.directories, 2);
  await assert.rejects(lstat(join(f.workspace, 'source')), { code: 'ENOENT' });
  if (operation === 'move') assert.equal(await readFile(join(f.workspace, 'target/nested/file'), 'utf8'), 'original');
});

for (const operation of ['copy', 'move', 'delete']) test(`worker-only ${operation} retains metadata and source ancestors while completing ordinary descendants`, async t => {
  const f = await fixture(t, [{ operation, path: 'source', ...(operation === 'delete' ? { recursive: true } : { destination: 'target' }) }], operation);
  await mkdir(join(f.workspace, 'source/.git'), { recursive: true });
  await mkdir(join(f.workspace, 'source/nested/.sp'), { recursive: true });
  await writeFile(join(f.workspace, 'source/.git/config'), 'git-kept');
  await writeFile(join(f.workspace, 'source/nested/.sp/settings'), 'agent-kept');
  await writeFile(join(f.workspace, 'source/nested/file'), 'ordinary');
  const prepared = await f.prepare(), validated = await f.validate(prepared), receipt = await f.execute(0, prepared, validated);
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt));
  assert.equal(receipt.skippedProtected, 2); assert.equal(receipt.coverageComplete, false);
  assert.equal(await readFile(join(f.workspace, 'source/.git/config'), 'utf8'), 'git-kept');
  assert.equal(await readFile(join(f.workspace, 'source/nested/.sp/settings'), 'utf8'), 'agent-kept');
  if (operation !== 'copy') { assert.equal(receipt.sourceRetained, true); await assert.rejects(lstat(join(f.workspace, 'source/nested/file')), { code: 'ENOENT' }); }
  if (operation !== 'delete') { assert.equal(await readFile(join(f.workspace, 'target/nested/file'), 'utf8'), 'ordinary'); await assert.rejects(lstat(join(f.workspace, 'target/.git')), { code: 'ENOENT' }); }
});

test('worker-only stale identities, changed content and foreign manifests fail before destination effects', async t => {
  const f = await fixture(t, [{ operation: 'copy', path: 'source', destination: 'target' }], 'copy');
  await writeFile(join(f.workspace, 'source'), 'before'); const prepared = await f.prepare(), validated = await f.validate(prepared);
  await writeFile(join(f.workspace, 'source'), 'after');
  let receipt = await f.execute(0, prepared, validated); assert.equal(receipt.status, 'failed_no_change');
  await assert.rejects(lstat(join(f.workspace, 'target')), { code: 'ENOENT' });
  const g = await fixture(t, [{ operation: 'write', mode: 'create', path: 'new-file', content: 'original' }]);
  const preparedText = await g.prepare(), validatedText = await g.validate(preparedText);
  receipt = await g.execute(0, preparedText, validatedText, {}, { ...g.items[0], content: 'changed after prepare' });
  assert.equal(receipt.status, 'failed_no_change'); await assert.rejects(lstat(join(g.workspace, 'new-file')), { code: 'ENOENT' });
  const bad = await g.rpc('execute', 0, g.items, [{ manifest: { ...preparedText[0].manifest, sha256: 'b'.repeat(64) }, validated: validatedText[0].validated }],
    { readyHash: 'a'.repeat(64), intentId: '12345678' });
  assert.equal(bad.items[0].receipt.status, 'failed_no_change'); await assert.rejects(lstat(join(g.workspace, 'new-file')), { code: 'ENOENT' });
});

test('worker creates a literal @ target alongside the plain file', async t => {
  const f = await fixture(t, [{ operation: 'write', mode: 'create', path: '@paper.txt', content: 'literal' }]);
  await writeFile(join(f.workspace, 'paper.txt'), 'plain');
  const prepared = await f.prepare(), validated = await f.validate(prepared);
  assert.equal((await f.execute(0, prepared, validated)).status, 'succeeded');
  assert.equal(await readFile(join(f.workspace, '@paper.txt'), 'utf8'), 'literal');
  assert.equal(await readFile(join(f.workspace, 'paper.txt'), 'utf8'), 'plain');
});
