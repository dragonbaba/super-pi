# Subagent Example

Delegate tasks to specialized subagents with isolated context windows.

Foreground and background children contribute their reported usage to the parent session's statistics and footer. The host records consecutive completions together by source, model and cache-reporting mode when the group changes or the child exits. Only newly observed work contributes usage on checkpoint continuation. Reading task status has no effect on totals. The footer's latest cache hit rate describes the parent's latest model request.

## Features

- **Isolated context**: Each subagent runs in a separate `pi` process
- **Status-only progress**: See whether each subagent is waiting, working, completed, or failed without exposing delegated task text or child output
- **Shared scheduling**: Foreground and background calls share one bounded FIFO per session runtime
- **Elapsed-time tracking**: Shows final runtime and refreshes running elapsed time with one component-owned timer while live rows are attached; completion, cache release and disposal stop the timer
- **Usage tracking**: Shows the resolved model, compact turns, tokens, cost, context usage and latest tool name while running, and retains the final summary on completion
- **Explicit responsibilities**: Every task requires scope, a verifiable deliverable and a stop condition; no token or turn quotas
- **Managed background work**: Task IDs, status/list/wait/cancel, one completion notification per batch, and session-owned cleanup
- **Abort support**: Ctrl+C propagates to kill subagent processes

## Structure

```
subagent/
├── README.md            # This file
├── index.ts             # The extension (entry point)
├── agents.ts            # Agent discovery logic
├── agents/              # Sample agent definitions
│   ├── scout.md         # Fast recon, returns compressed context
│   ├── planner.md       # Creates implementation plans
│   ├── reviewer.md      # Code review
│   └── worker.md        # Scoped implementation with delegated capabilities
└── prompts/             # Workflow presets (prompt templates)
    ├── implement.md     # scout -> planner -> worker
    ├── scout-and-plan.md    # scout -> planner (no implementation)
    └── implement-and-review.md  # worker -> reviewer -> worker
```

## Installation

Copy this extension directory into `~/.sp/agent/extensions/subagent`. Copy any agent definitions you want to use into `~/.sp/agent/agents` and workflow prompts into `~/.sp/agent/prompts`.

Do not symlink agent definitions from repositories or other untrusted locations. Discovery canonicalizes each definition and rejects links outside the configured agent directory.

## Security Model

This tool executes a separate `pi` subprocess with a delegated role prompt/tool policy and a separately resolved provider/model route.

**Project-local agents** (`.sp/agents/*.md`) are repo-controlled prompts that can instruct the model to read files, run bash commands, etc.

**Default behavior:** Only loads **user-level agents** from `~/.sp/agent/agents`.

To enable project-local agents, pass `agentScope: "both"` (or `"project"`). Only do this for repositories you trust.

Project scope is accepted only when Pi reports `ctx.isProjectTrusted()`. This check happens **before** project agent discovery, and `confirmProjectAgents: false` never bypasses it. Interactive runs additionally confirm requested project agents by default. Headless JSON/print runs default-deny project scope because they cannot confirm; trusted automation must explicitly set `confirmProjectAgents: false`.

Each child starts with extensions, skills, templates, and session persistence disabled. A dedicated `child-guard.ts` is loaded explicitly. Security controls include:

- every single/parallel/chain task requires a deeply frozen, non-enumerable, one-call grant from the Session permission controller; the task `cwd`, originating tool-call ID, and filesystem device/inode identity must all match immediately before launch. Primary and identity-valid added workspaces are supported, while `full-access` delegates only the explicitly requested exact cwd rather than ambient filesystem access;
- child environment uses a small runtime allowlist, resolved provider-scoped auth variables only, and `SP_CODING_AGENT_DIR` so custom Pi auth storage still works; arbitrary parent variables and session metadata are not inherited;
- **parent-routed children** (normal sessions with `parentExecution`) inherit the parent's `SessionExecutionPolicy` for file and shell tools, narrowed by role `tools` and `readOnly`. `child-guard.ts` registers no `tool_call` hook, runs no child-side tree pre-scan or `bashRiskReason` filter, and the assigned `cwd` only rebases relative paths (granting no extra permission); `read`, `ls`, `find`, and `grep` follow the same parent permission mode across primary, added, and external directories. On structured file tools, the parent relay runs a per-path `auth.json` check without scanning directory trees (linear in supplied explicit targets and missing path depth; independent of directory tree size): it blocks exact `auth.json` (including symlinks) on `read`, `ast_search`, `ls`, `find`, `write`, `edit`, destinations (including inside `file_batch`), and exact `grep`; on ancestor `grep` targets, it excludes `auth.json` via relative path exclusion without rejecting unrelated files or scanning the tree (merging with any strict-descendant `read` `deny` path exclusions from `SessionExecutionPolicy` up to `MAX_SEARCH_EXCLUSIONS_PER_CALL`, while `file_path` ancestors still block); `copy`/`move`/`delete` sources (including inside `file_batch`) still block both exact `auth.json` and its ancestors (e.g. `<agentDir>/config` or above); `ls`, `find`, destinations other than `auth.json`, and sibling files in `<agentDir>` remain unaffected. Cancelling a request during this preflight aborts cleanly (`not_executed`) without stopping the workspace channel or skipping subsequent calls. Delegated shells reject `background: true`, and `bash` (when explicitly enabled) in `host-write` remains outside this file-tool guard and is not a shell sandbox;
- **standalone legacy children** (without `parentExecution`) keep `child-guard.ts` / `child-security.ts` active: built-in file tools are limited to the assigned workspace, block `.env`, Pi auth storage, private keys, browser profiles, and common SSH/cloud credential directories (safe templates such as `.env.example` remain readable), and run bounded recursive traversal checks;
- agents without a `tools` declaration receive only `read, grep, find, ls`; a parent `read-only` grant or explicit task `readOnly: true` strips `write`, `edit`, and `bash`, project agents can never receive Bash, and a user agent must explicitly list `bash`;
- user-agent Bash is a **trusted capability** and is enabled only by an explicit `bash` entry in that user-owned agent's `tools`. Parent-routed Bash inherits the parent's permission policy and relies on `background: true` rejection plus process-tree cleanup (`WindowsShellJob` / `taskkill` on Windows, process groups on Unix) rather than regex filtering; standalone legacy Bash retains `bashRiskReason` checks for credential reads, environment enumeration, workspace-changing commands, out-of-workspace writes, and detached/background or persistent process launch forms;
- Windows termination synchronously waits for the absolute System32 `taskkill.exe /T /F`; Unix children run in a process group and the complete group receives TERM/KILL. Tasks have no total execution deadline; explicit cancellation, session revocation and process cleanup remain effective, as do independent provider/transport timeouts;
- stderr, individual JSON lines, raw JSON transport bytes/events, retained completion events, messages/details, chain handoff text, and model-visible per-task output have independent hard bounds; high-frequency incremental events no longer consume the retained-event budget, and oversized assistant events retain bounded final-text head/tail while discarding large traces/details;
- a partially successful parallel batch returns completed sibling outputs plus bounded failure summaries so successful work is reusable; an all-failed or externally aborted batch still fails.

Standalone Bash filtering is **not** an OS sandbox or a complete shell parser, and parent-routed Bash inherits the parent's shell authority without regex keyword filtering. Bash is therefore disabled for repo-controlled project agents rather than presented as isolation, and defaults off for user agents too. Adding `bash` is an explicit opt-in for trusted definitions; use a VM/container or sandbox mode for hostile code.

## Usage

### Single agent

Define the assignment in the top-level `subagent` call. It starts the child and returns its result in the foreground by default.

```json
{
  "agent": "scout",
  "task": "Trace where an incoming request is authenticated.",
  "scope": "HTTP request middleware",
  "deliverable": "Authentication entry point and its caller, with file locations",
  "stopCondition": "Return once the caller and entry point are identified, or report the missing link",
  "readOnly": true
}
```

### Parallel execution
```text
Run 2 scouts in parallel: one to find models, one to find providers
```

For multiple audits in the same cwd, set `readOnly: true` on each task explicitly:

```json
{
  "tasks": [
    { "agent": "scout", "task": "Locate model registration.", "scope": "Model registry module", "deliverable": "Entry points and file locations", "stopCondition": "Return once registration flow is established or report the blocker", "readOnly": true },
    { "agent": "reviewer", "task": "Review provider cancellation changes.", "scope": "Provider cancellation diff and its callers", "deliverable": "Actionable defects with triggers and locations", "stopCondition": "Return after reviewing the scoped paths", "readOnly": true }
  ]
}
```

Task prose does not change capabilities; `readOnly` is the formal permission downgrade.

### Chained workflow
```
Use a chain: first have scout find the read tool, then have planner suggest improvements
```

### Workflow prompts
```
/implement add Redis caching to the session store
/scout-and-plan refactor auth to support OAuth
/implement-and-review add input validation to API endpoints
```

## Tool Modes

| Mode | Parameter | Description |
|------|-----------|-------------|
| Single | `{ agent, task, scope, deliverable, stopCondition }` | One agent, one objective |
| Parallel | `{ tasks: [...] }` | Independent tasks share the session FIFO (default 64 tasks, 16 concurrent) |
| Chain | `{ chain: [...] }` | Sequential with `{previous}` placeholder |

Every parallel/chain item requires the same responsibility fields as single mode.
Each field must be nonblank and at most 1024 characters; the task and three fields,
including their labels, must fit 16384 characters. The whole batch is checked before
launch. A chain's expanded handoff is checked again before that step starts.
Existing scripts must add these fields. They express responsibilities, not file
access permissions; workspace grants and `readOnly` remain the enforcement boundary.

Give each child only the evidence needed for its one objective. Scout establishes
facts, planner produces a plan, reviewer reports actionable defects, and worker
implements the assigned change. Skip roles whose output already exists, keep
dependent steps sequential and avoid overlapping investigations. Every child is
instructed to return concise evidence/results on completion, or report a blocker
instead of expanding scope. Token/turn statistics are informational; concurrency,
task-count and context-retention limits still apply. There is no total execution
deadline, and the delegation tool no longer accepts `timeoutMs` at any task level.
The management tool's `wait.timeoutMs` only bounds waiting and does not kill work.

Continue independent work while background tasks run. End the current turn if
the next step depends on a result. The completion report goes to the parent model
and wakes an idle session. The TUI shows counts in the status line. Use `/tasks`
and `/tasks status <id>` to inspect a result.
Use the existing task IDs for status and refine a running checkpoint task with
`tasks steer`. Verify deliverables and assign only unresolved work. Reuse
successful work and never replay completed tools or modifications as failure recovery.

Plan long assignments before launching: name a bounded phase and an early handoff
point in `stopCondition`. The tool advertises checkpoint capacity (1 MiB / 128
messages) and the handoff threshold (768 KiB / 96 messages).
Checkpoint-enabled children see
current/remaining stored bytes and message slots at startup and in request context.
Resumed history consumes the same capacity.

At the handoff threshold the child loses tool access and returns completed work,
verification, changed files, remaining work and a specific next assignment. A final
text response that triggers the threshold gets one follow-up summary request.
Chains return before dependent steps launch; parallel results label handoffs
separately. Review the result before assigning a fresh phase; do not repeatedly
resume a nearly full checkpoint. A single oversized turn preserves the last valid
checkpoint with pending effects and reports that the turn was not saved, then
hands back work. Invalid content, storage and communication failures still fail.
The task's terminal state describes execution ending, not acceptance of the whole
objective. See [checkpoint and handoff details](../../../docs/background-tasks.md).

## Output Display

**All views**:
- Batch completion counts plus waiting/working/failed counts
- Per-agent status icon (○/⏳/✓/✗), role name, and elapsed runtime
- Model and usage stats: `model: provider/model · 3 turns ↑input ↓output RcacheRead WcacheWrite $cost ctx:contextTokens`
- The latest child tool name is compact status metadata; delegated task text, tool arguments/results, child output and raw timeout/error bodies stay hidden, including with Ctrl+O

**Parallel mode streaming**:
- Shows every agent with live status (○ waiting, ⏳ working, ✓ completed, ✗ failed)
- Updates as each task makes progress
- Shows compact completion, working, waiting, and failure counts
- Returns each completed task's final output to the parent model, capped at 50 KB per task
- Bounds retained task/details data and throws structured Pi tool errors for validation, trust, cancellation, and child failures
- Preserves bounded stderr/startup diagnostics internally for parent-model error handling, but never renders those bodies in the user-facing status card
- Keeps repaint work bounded: result states are counted in one pass and status strings are built directly without per-repaint collection arrays; one stable timer callback refreshes attached live rows once per second without publishing protocol updates. Completion and cache release clear the timer, live owner and invalidator

## Agent Definitions

Agents are markdown files with YAML frontmatter:

```markdown
---
name: my-agent
description: What this agent does
tools: read, grep, find, ls
---

System prompt for the agent goes here.
```

**Locations:**
- `~/.sp/agent/agents/*.md` - User-level (always loaded)
- `.sp/agents/*.md` - Project-level (only with `agentScope: "project"` or `"both"`)

Project agents override user agents with the same name when `agentScope: "both"`. Project-agent prompts remain bound to the trusted primary project and cannot be delegated to an additional or `full-access-exact` workspace; user-level agents can use those explicitly granted roots.

Definitions are fail-closed: files/prompts are capped at 128 KiB; `name` is 1–64 safe identifier characters; `description` is 1–500 characters; `tools` is parsed in one bounded pass as at most 32 comma-separated safe tool identifiers. Empty segments and invalid definitions are rejected, and agent-file symlinks escaping their canonical agent directory are ignored. Legacy `model` frontmatter is role-inert: it is ignored rather than used as execution configuration.

## Limits and delegation

The model receives the effective limits and delegation guidance in the tool
description before its first call; `tasks` and `chain` schemas expose the same
per-call maximum. `/subagent-limits` shows the effective values and configuration
path. Limits are ceilings, not suggested task counts. Each child should have a
distinct objective, scope/files, existing evidence, expected output and stop
condition. Avoid duplicate investigation and splitting trivial work into agents.

| Setting | Default | Hard maximum | Scope |
| --- | ---: | ---: | --- |
| `maxConcurrent` | 16 | 64 | Running children across calls in this session runtime |
| `maxTasks` | 64 | 256 | Tasks per call **and** reserved child slots across unfinished calls |

Configure `~/.sp/agent/config/subagent-limits.json` (or the active
`SP_CODING_AGENT_DIR`'s `config` directory), then reload:

```json
{ "maxConcurrent": 32, "maxTasks": 128 }
```

Both values must be positive integers and `maxConcurrent <= maxTasks`. Unknown
keys, invalid JSON, oversized files and invalid limits fail explicitly; they are
not silently clamped. Configuration loads once per extension runtime. Independent
Super Pi sessions have independent schedulers; this is not a machine-wide quota.

Tasks above the concurrency limit queue. Requests exceeding the batch or session
capacity fail before launching children with requested/current/maximum counts and
a short recovery instruction. Admission reserves the entire batch, including
preflight model resolution, until that call finishes or fails. Completed siblings
still occupy their batch reservation so long-running tails cannot accumulate
unbounded retained batch inputs/results. `/tasks` distinguishes running,
active/queued, and reserved slots. The runtime rejects overlapping workspaces
(including parent/child directories) whenever either task has write access,
both within a parallel batch and across accepted calls. Use `readOnly: true` on
all overlapping tasks for concurrent research, or isolated workspaces for writers.
Sequential chain steps may share workspaces; their reservation still excludes
overlapping calls until the entire chain finishes.

## Background tasks

Set `background: true` in a live TUI or RPC session with the built-in
`tasks` or `subagent_tasks` tool visible at the top level. Default sessions retain
the enabled launcher and management controls from the first request. Define
the assignment and use the exposed launcher directly. If only the
launcher is active, use `tools.tool_search({query:"subagent_tasks",exact:true})`
and check that the controller was activated before submitting a background task.
Omit `background` or set it to
`false` to wait for the result in the foreground.

```json
{
  "background": true,
  "tasks": [
    { "agent": "scout", "task": "Find parser entry points.", "scope": "Parser module", "deliverable": "Entry points and evidence locations", "stopCondition": "Return when the entry points are identified", "readOnly": true },
    { "agent": "reviewer", "task": "Review cancellation ownership.", "scope": "Cancellation changes and owner cleanup", "deliverable": "Actionable defects with evidence", "stopCondition": "Return once the scoped ownership paths are covered", "readOnly": true }
  ]
}
```

The call returns one task ID per child immediately. Keep those IDs. Continue
independent work or end the turn until the single batch completion report wakes
the idle session. `subagent_tasks` supports:

- `list`: current and retained completed tasks;
- `status` with `id`: state and bounded final result;
- `wait` with `id` and optional `timeoutMs`: wait up to 60,000 ms (default 10,000);
- `cancel` with `id`: stop one child without cancelling unrelated siblings.

`/tasks` lists statuses; `/tasks status <id>` reads a result and `/tasks cancel <id>` cancels from the UI. Waiting timeout
or cancelling a wait does **not** cancel the underlying task. Cancellation remains
`cancelling` until child/prompt-file cleanup settles. A failed or cancelled parallel
child preserves other children's successful results. A failed chain skips the
dependent steps. Foreground tasks also receive IDs in the task list.

Background writers require an explicitly authorized isolated workspace outside
the parent's workspace. Research in the parent's workspace must request
`readOnly: true`. Existing workspace grants, project trust, tool restrictions,
credential filtering and immediate pre-launch identity checks still apply.
Background work cannot prompt for new child permissions or grant itself more
access. Permission changes cancel existing tasks.

Result history retains at most `maxTasks` completed records, each capped at 12,000
characters including its truncation marker. Old records expire as new tasks complete;
active records are separately bounded by `maxTasks`. At most 64 waits may be
pending. Prompts, child transcripts, credentials and processes are not retained in
completed records. Status-card progress contains owned metadata snapshots only at
child start/finish; raw child events do not publish copies of the batch.

Session replacement, reload and quit cancel children and release records/listeners.
Notifications from obsolete permission/session generations are suppressed. Print
and JSON modes reject background execution because they do not own a continuing
interactive session. Persistent sessions restore bounded historical observations;
missing completion becomes `interrupted` with unknown effects. History never
restores permissions, replays work or sends a completion notification. In-memory
sessions lose their history at exit. Background execution does not survive exit;
explicit `checkpoint: true` and `resumeTaskId` can continue completed context under a
fresh authorized assignment. A daemon remains out of scope. Shell task management shares
the `tasks` surface; see [history, limits and storage behavior](../../../docs/background-tasks.md).
See the [implementation and follow-up plan](../../../docs/subagent-task-management-plan.md).

## Provider/model assignments

Role definitions and execution routes are deliberately separate. Use `/subagent-model` to inspect or change the persistent routes stored in `~/.sp/agent/config/subagent-models.json`:

```text
/subagent-model
/subagent-model list
/subagent-model set <agent> <provider> <model> [off|minimal|low|medium|high|xhigh|max]
/subagent-model clear <agent>
/subagent-model clear-all
```

With UI, `/subagent-model` opens one continuous role → provider → model → supported thinking-level picker; cancelling any stage leaves the file unchanged. In headless mode it falls back to the bounded list output. Use `/subagent-model list` for explicit non-interactive inspection.

Assignments use an exact provider/model pair already known to Pi's model registry. The optional thinking level is independent. An unassigned role inherits the parent session's exact provider, model, and thinking level. Provider definitions and credentials remain owned by Pi's normal model/provider configuration; this file stores routes only. Writes are bounded, deterministic, same-directory atomic replacements. Assignment keys are role names, so a project role overriding a user role with the same name uses the same route.

## Sample Agents

| Agent | Purpose | Tools |
|-------|---------|-------|
| `scout` | Fast codebase recon | read, grep, find, ls, bash |
| `planner` | Implementation plans | read, grep, find, ls |
| `reviewer` | Code review | read, grep, find, ls, bash |
| `worker` | General-purpose | Explicitly declared tools; omitted `tools` means read-only discovery tools |

## Workflow Prompts

| Prompt | Flow |
|--------|------|
| `/implement <query>` | Optional missing-evidence scout / planner, then worker |
| `/scout-and-plan <query>` | Optional missing-evidence scout, then planner |
| `/implement-and-review <query>` | worker → reviewer; a further worker only for actionable findings |

## Error Handling

- **Exit code != 0**: `execute` throws with bounded stderr/output (Pi marks the tool result `isError: true`)
- **stopReason "error"**: LLM error is thrown with its message
- **stopReason "aborted"**: Ctrl+C terminates the process tree and throws
- **Chain mode**: Stops and throws at the first failing step
- **Parallel mode**: Completes scheduled tasks, preserving successful outputs with bounded failure summaries; all-failed or externally aborted batches fail

## Limitations

- Parallel model-visible output is capped at 50 KB per task; retained details are independently bounded
- Agents and model assignments are loaded fresh on each invocation (allows editing without another reload after the command is registered)
- Limits are configurable within the documented hard ceilings; mutation-capable siblings cannot share one cwd. Use `readOnly: true` for same-cwd audit tasks or chain/sequential execution for writers
- Foreground and session-owned background tasks run until completion, explicit cancellation or session revocation, subject to provider/transport errors and bounded context retention; applications must keep the owning session alive
- Child guard rules are policy checks, not an operating-system security boundary

## Verification

```bash
node --experimental-strip-types --test tests/subagent-management.test.ts tests/subagent-hot-paths.test.ts
node --expose-gc --experimental-strip-types scripts/bench/subagent-management.ts
npm run check
```

The included `tsconfig.json` resolves the installed Pi 0.84 type declarations in this Windows installation.
