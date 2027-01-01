import assert from 'node:assert/strict';
import test from 'node:test';
import { visibleWidth } from '@super-pi/tui';
import { alphaSession } from './helpers/alpha-session.ts';
import { alphaMessage } from './helpers/alpha-stream.ts';
import { summarizeFooterUsage } from '../packages/statusline/src/usage.ts';
import { getUsageCostBreakdown } from '../packages/coding-agent/src/core/usage-totals.ts';
import type { ExtensionAPI } from '../packages/coding-agent/src/core/extensions/types.ts';
import { registerManagedTasks, type ManagedTaskRegistration } from '../packages/coding-agent/src/core/tasks/managed-tasks.ts';
import { SubagentTasks } from '../packages/coding-agent/src/core/tasks/tasks.ts';

test('extension usage reaches stats and both footer summaries without entering the prompt', async () => {
  const parent = alphaMessage([{ type: 'text', text: 'parent' }]);
  parent.usage.input = 5;
  parent.usage.cacheRead = 5;
  parent.usage.cost.total = 1;
  let registration!: ManagedTaskRegistration;
  const f = await alphaSession({ messages: [parent], extensions: [(pi: ExtensionAPI) => {
    registration = registerManagedTasks(pi, 'subagent', { tasks: new SubagentTasks(1), guidance: 'test', list: () => '' });
  }] });
  try {
    await f.mode.init();
    const before = f.session.getSessionStats();
    const child = structuredClone(parent.usage);
    child.input = 7; child.cacheRead = 0; child.cost.total = 2;
    const record = registration.captureSubagentUsage!();
    record({ kind: 'subagent', provider: 'test', model: 'child', usage: child });
    child.input = 99;
    const after = f.session.getSessionStats();
    assert.equal(after.totalMessages, before.totalMessages);
    assert.equal(after.tokens.input, before.tokens.input + 7);
    assert.equal(after.cost, before.cost + 2);
    const entries = f.sessionManager.getEntries();
    const summary = summarizeFooterUsage(entries);
    assert.equal(summary.cost, 3);
    assert.equal(summary.latestCacheHitRate, summarizeFooterUsage(entries.slice(0, -1)).latestCacheHitRate);
    assert.ok(f.internal.footer.render(300).join('').includes('$3.000'));
    assert.equal(getUsageCostBreakdown(entries).find(row => row.key === 'test/child')?.cost, 2);
    assert.deepEqual(f.sessionManager.buildSessionContext().messages, [parent]);
    f.session.dispose();
    assert.throws(() => registration.captureSubagentUsage!());
    record({ kind: 'subagent', provider: 'test', model: 'draining', usage: child });
    await f.session.waitForSessionLeaseRelease();
    assert.equal(f.session.getSessionStats().cost, after.cost + 2);
    assert.throws(() => record({ kind: 'subagent', provider: 'test', model: 'late', usage: child }), /closed or replaced/);
    f.sessionManager.newSession();
    assert.throws(() => record({ kind: 'subagent', provider: 'test', model: 'late', usage: child }), /closed or replaced/);
    assert.equal(f.session.getSessionStats().cost, 0);
  } finally { await f.release(); }
});

test('footer consumes appended session names without historical entry copies', async (t) => {
  const message = alphaMessage([{ type: 'text', text: 'fixture' }]);
  message.usage.cost.total = 2;
  const f = await alphaSession({ messages: [message] });
  // These assertions measure scans, not narrow-screen truncation. Include the
  // actual temporary path and branch so fixture session names stay visible.
  const width = visibleWidth(f.sessionManager.getCwd()) + visibleWidth(f.internal.footerDataProvider.getGitBranch() ?? '') + 256;
  let entryCopies = 0;
  const getEntries = f.sessionManager.getEntries.bind(f.sessionManager);
  t.mock.method(f.sessionManager, 'getEntries', () => { entryCopies++; return getEntries(); });
  try {
    for (const name of ['first-name', ' latest-name ', '']) {
      f.sessionManager.appendSessionInfo(name);
      entryCopies = 0;
      assert.equal(f.sessionManager.getSessionName(), name.trim() || undefined);
      const rendered = f.internal.footer.render(width).join('\n');
      assert.equal(entryCopies, 0, 'session names and usage share the append cursor without copying history');
      assert.ok(rendered.includes('$2.000'));
      if (name.trim()) assert.ok(rendered.includes(name.trim()));
      else assert.ok(!rendered.includes('latest-name') && !rendered.includes('first-name'));
    }
  } finally { await f.release(); }
});

test('footer usage traversal does not request an iterator result per history entry', async (t) => {
  const messages = Array.from({ length: 5000 }, () => alphaMessage([{ type: 'text', text: 'completed usage fixture' }]));
  messages[0]!.usage.input = 2500; messages[0]!.usage.cost.total = 1.25;
  const f = await alphaSession({ messages });
  const width = visibleWidth(f.sessionManager.getCwd()) + visibleWidth(f.internal.footerDataProvider.getGitBranch() ?? '') + 256;
  let iteratorResults = 0; let entryCopies = 0;
  try {
    f.sessionManager.appendSessionInfo('retained usage semantics');
    const getEntries = f.sessionManager.getEntries.bind(f.sessionManager);
    t.mock.method(f.sessionManager, 'getEntries', () => {
      const entries = getEntries(); entryCopies++;
      // Instrument only this returned copy; canonical session storage and the
      // native Array prototype remain unchanged. Indexed reads stay ordinary.
      Object.defineProperty(entries, Symbol.iterator, { value: function () {
        const iterator = Array.prototype[Symbol.iterator].call(this);
        return { next() { iteratorResults++; return iterator.next(); }, [Symbol.iterator]() { return this; } };
      } });
      return entries;
    });
    const expected = f.internal.footer.render(width);
    assert.ok(expected.some((line: string) => line.includes('retained usage semantics')));
    assert.equal(iteratorResults, 0, 'avoid per-entry iterator protocol work in the measured footer loop');
    assert.deepEqual(f.internal.footer.render(width), expected);
    assert.equal(entryCopies, 0, 'initial and unchanged frames use the cursor without a history copy');
  } finally { t.diagnostic(JSON.stringify({ history: messages.length, iteratorResults, entryCopies })); await f.release(); }
});

test('footer extension statuses skip warm copies and keep one comparator on actual changes', async (t) => {
  const f = await alphaSession();
  const comparisons = new Set<unknown>(); const transforms = new Set<unknown>();
  const sort = Array.prototype.sort; const map = Array.prototype.map; const from = Array.from;
  function isStatusList(value: any[]) { return Array.isArray(value[0]) && typeof value[0][0] === 'string' && value[0][0].startsWith('g2s-status-'); }
  try {
    f.internal.footerDataProvider.setExtensionStatus('g2s-status-z', ' second\nline ');
    f.internal.footerDataProvider.setExtensionStatus('g2s-status-a', ' first\tline ');
    const expected = f.internal.footer.render(120);
    assert.ok(expected[2].includes('first line second line'));
    t.mock.method(Array as any, 'from', function (this: any, ...args: any[]) {
      const result = Reflect.apply(from, this, args);
      if (isStatusList(result)) {
        // Instrument only the copied status array, never Array.prototype.
        Object.defineProperty(result, 'sort', { value: function (this: any[], compare: any) {
          comparisons.add(compare); return sort.call(this, compare);
        } });
        Object.defineProperty(result, 'map', { value: function (this: any[], transform: any, receiver: any) {
          transforms.add(transform); return map.call(this, transform, receiver);
        } });
      }
      return result;
    });
    for (let render = 0; render < 3; render++) assert.deepEqual(f.internal.footer.render(120), expected);
    assert.equal(comparisons.size, 0, 'unchanged statuses do not copy or sort');
    assert.equal(transforms.size, 0, 'unchanged statuses do not map');
    f.internal.footerDataProvider.setExtensionStatus('g2s-status-z', 'third\nline');
    assert.ok(f.internal.footer.render(120)[2].includes('first line third line'));
    f.internal.footerDataProvider.setExtensionStatus('g2s-status-z', ' second\nline ');
    assert.deepEqual(f.internal.footer.render(120), expected);
    assert.equal(comparisons.size, 1, 'actual changes reuse one comparator');
    assert.equal(transforms.size, 0, 'changed statuses use the direct sanitizer loop');
  } finally { t.mock.reset(); t.diagnostic(JSON.stringify({ renders: 3, comparators: comparisons.size, transforms: transforms.size })); await f.release(); }
});
