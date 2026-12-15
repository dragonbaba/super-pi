import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR_NAME, getConfigDir } from '../packages/coding-agent/src/config.ts';
import { ProjectTrustStore } from '../packages/coding-agent/src/core/trust-manager.ts';

const lifecycleScenarios = ['quit', 'ctrl-d', 'double-ctrl-c', 'extension', 'SIGTERM', 'SIGHUP', 'active-stream', 'active-tool', 'active-compaction', 'startup-quit', 'stdout-close', 'active-stream/stdout-close', 'active-tool/stdout-close', 'active-compaction/stdout-close', 'quit/progress', 'stdout-close/progress', 'active-stream/stdout-close/progress'];
// Settings parsing and project trust run before the fullscreen renderer starts.
const configurationScenarios = ['settings-absent', 'settings-malformed', 'project-trusted', 'project-untrusted', 'project-empty-untrusted'];
const mode = 'fullscreen';
for (const scenario of [...lifecycleScenarios, ...configurationScenarios]) {
  const kind = scenario.split('/')[0]!;
  const outputLost = scenario.split('/').includes('stdout-close');
  test(`pipe-backed real CLI ${mode}/${scenario}`, { skip: process.platform === 'win32' && kind.startsWith('SIG') ? 'Windows kill signals terminate externally; native POSIX signal CI required' : false }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'g2s-cli-'));
    const agent = join(root, 'agent'); mkdirSync(agent);
    const config = getConfigDir(agent); mkdirSync(config);
    const projectCase = kind.startsWith('project-');
    const capture = kind === 'quit' || kind.startsWith('settings-') || kind === 'startup-quit' || projectCase ? join(root, 'startup-capture.jsonl') : '';
    if (kind !== 'settings-absent') writeFileSync(join(config, 'settings.json'), kind === 'settings-malformed' ? '{"quietStartup":' : JSON.stringify({ quietStartup: true, theme: 'dark', terminal: { showTerminalProgress: scenario.endsWith('/progress') }, compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 128 } }));
    if (projectCase) {
      if (kind === 'project-empty-untrusted') {
        writeFileSync(join(root, 'AGENTS.md'), 'Fixture instructions\n');
      } else {
        const extensions = join(root, CONFIG_DIR_NAME, 'extensions'); mkdirSync(extensions, { recursive: true });
        writeFileSync(join(extensions, 'alpha-project.js'), "export default function(pi) { pi.on('session_start', () => process.stderr.write('ALPHA_PROJECT_EXTENSION_LOADED\\n')); }\n");
      }
      new ProjectTrustStore(agent).set(root, kind === 'project-trusted');
    }
    const child = spawn(process.execPath, ['--import', new URL('./fixtures/alpha-cli-preload.mjs', import.meta.url).href,
      '--import', new URL('../scripts/alpha-startup-capture.mjs', import.meta.url).href,
      fileURLToPath(new URL('../packages/coding-agent/dist/cli.js', import.meta.url)), '--no-session', ...(projectCase ? [] : ['--no-extensions']), kind === 'active-tool' ? '--no-builtin-tools' : '--no-tools', '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-themes',
      '--extension', fileURLToPath(new URL(kind.startsWith('active-') ? './fixtures/alpha-cli-active-extension.mjs' : './fixtures/alpha-cli-extension.mjs', import.meta.url))], {
      cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, SP_CODING_AGENT_DIR: agent,
        SP_CODING_AGENT_SESSION_DIR: join(root, 'sessions'), SP_OFFLINE: '1', SP_TUI_WRITE_LOG: '', SP_ALPHA_STARTUP_CAPTURE: capture, ALPHA_EXIT_KIND: kind }, stdio: 'pipe' });
    let stdout = ''; let stderr = ''; let ready = false; let permissionStep = 0; let sendTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => child.kill(), 15000);
    child.once('exit', () => { if (sendTimer) clearTimeout(sendTimer); });
    child.stdout.on('data', data => {
      stdout += data.toString(); assert.ok(stdout.length <= 1024 * 1024, 'bounded capture');
      // Custom host tools require the same explicit menu choice as a real user.
      if (kind === 'active-tool' && permissionStep === 1 && stdout.includes('选择当前 Session 权限')) {
        // Navigation and confirmation must be separate reads. Wait for the selected
        // row on the actual terminal before confirming the permission change.
        permissionStep = -1; child.stdin.write('\x1b[B\x1b[B\x1b[B\x1b[B');
      } else if (kind === 'active-tool' && permissionStep === -1 && stdout.includes('› 5 · 宿主机完全权限')) {
        permissionStep = 2; child.stdin.write('\r');
      } else if (kind === 'active-tool' && permissionStep === 2 && stdout.includes('切换到宿主机完全权限') && stdout.includes('› 否')) {
        permissionStep = -2; child.stdin.write('\x1b[A');
      } else if (kind === 'active-tool' && permissionStep === -2 && stdout.includes('› 是')) {
        permissionStep = 3; child.stdin.write('\r');
      } else if (kind === 'active-tool' && permissionStep === 3 && stdout.includes('当前权限：宿主机完全权限')) {
        permissionStep = 4; child.stdin.write('fixture\r');
      }
      if (!ready && stdout.includes('ALPHA_CLI_READY')) {
        ready = true;
        sendTimer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed) return;
          if (kind === 'stdout-close') { child.stdout.destroy(); child.stdin.write('/quit\r'); }
          else if (kind === 'active-tool') { permissionStep = 1; child.stdin.write('/permissions\r'); }
          else if (kind.startsWith('active-')) child.stdin.write(kind === 'active-compaction' ? '/alpha-compact\r' : 'fixture\r');
          else if (kind.startsWith('SIG')) child.kill(kind as NodeJS.Signals);
          else if (kind !== 'extension' && kind !== 'startup-quit') child.stdin.write(kind === 'quit' ? '/quit\r' : kind === 'ctrl-d' ? '\x04' : '\x03\x03');
        }, 100);
      }
    });
    let quitSent = false;
    child.stderr.on('data', data => {
      stderr += data.toString();
      if (kind.startsWith('active-') && !quitSent && stderr.includes('ALPHA_ACTIVE\n')) {
        if (outputLost) child.stdout.destroy();
        quitSent = true; child.stdin.write('/quit\r');
      }
    });
    try {
      const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      assert.equal(ready, true, stderr.slice(-2000));
      t.diagnostic(JSON.stringify({ mode, scenario, code, shutdownEmissions: stderr.split('ALPHA_SESSION_SHUTDOWN').length - 1, exitState: stderr.match(/ALPHA_EXIT:[^\n]+/)?.[0] }));
      assert.equal(code, outputLost ? 129 : 0, stderr.slice(-2000));
      assert.doesNotMatch(stderr, /uncaughtException|disposed ProcessTerminal|UnhandledPromiseRejection/);
      assert.equal(stderr.split('ALPHA_SESSION_SHUTDOWN').length - 1, kind === 'active-tool' ? 2 : 1);
      if (kind === 'active-tool') assert.equal(permissionStep, 4, 'menu selection completed before invoking the host fixture');
      assert.match(stderr, outputLost ? /ALPHA_EXIT:129:RAW:false/ : /ALPHA_EXIT:0:RAW:false/);
      if (kind === 'quit' && !outputLost) {
        const restored = stdout.lastIndexOf('\x1b[?1049l');
        assert.ok(restored >= 0, 'alternate screen restored');
        assert.ok(stdout.slice(0, restored).includes('ALPHA_RENDER_RESIDUE'), 'fixture was actually rendered');
        assert.doesNotMatch(stdout.slice(restored), /ALPHA_RENDER_RESIDUE|\x1b\[2K/, 'no transcript redraw after returning to the shell');
      }
      if (projectCase) {
        assert.equal(stderr.split('ALPHA_PROJECT_EXTENSION_LOADED').length - 1, kind === 'project-trusted' ? 1 : 0);
        assert.ok(stderr.includes(`ALPHA_PROJECT_TRUST:${kind === 'project-trusted'}\n`), stderr);
        assert.equal(new ProjectTrustStore(agent).get(root), kind === 'project-trusted', 'startup preserves the isolated trust decision');
      }
      if (kind === 'settings-malformed') {
        assert.match(stdout + stderr, /Invalid settings file/);
        assert.equal(readFileSync(join(config, 'settings.json'), 'utf8'), '{"quietStartup":', 'fallback must not overwrite malformed user settings');
      }
      if (kind.startsWith('active-')) {
        assert.equal(quitSent, true);
        assert.ok(stderr.includes(`ALPHA_ACTIVE_CLEANED:true:REQUESTS:${kind === 'active-compaction' ? 0 : 1}:TOOLS:${kind === 'active-tool' ? 1 : 0}`));
        if (kind === 'active-compaction') assert.match(stderr, /ALPHA_COMPACTION_SETTLED:true/);
      }
      if (!outputLost) assert.ok(stdout.includes('\x1b[?2004l'));
      if (capture) {
        const records = readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        assert.ok(records.length < 256);
        assert.equal(records.filter(record => record.phase === 'input-ready').length, kind === 'startup-quit' ? 0 : 1);
        if (kind === 'startup-quit') assert.equal(records.filter(record => record.phase === 'startup-cancelled').length, 1);
        assert.ok(records.some(record => record.phase === 'tui-start'));
        for (const record of records) {
          assert.deepEqual(Object.keys(record).sort(), ['duration', 'generation', 'phase']);
          assert.equal(typeof record.duration, 'number'); assert.equal(typeof record.generation, 'number');
          assert.match(record.phase, /^[a-z-]+$/);
        }
      }
      t.diagnostic(JSON.stringify({ mode, scenario, code, rawRestored: true, terminalRestoreDelivered: !outputLost, nativePty: false }));
    } finally {
      clearTimeout(timeout); if (sendTimer) clearTimeout(sendTimer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
