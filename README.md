# Super Pi

An extensible terminal AI coding assistant for real engineering work, focused on controlled execution, continuing project context, and long-session terminal workflows.

[简体中文](README.zh-CN.md) · [Quick start](#quick-start) · [Documentation](docs/README.md) · [Upstream follow-up](docs/upstream-pi-history-followup-plan.md) · [GPL-3.0-only](LICENSE)

Super Pi is a source-first coding agent. It combines a model provider, project files, and local tools into a persistent working environment: inspect a project, plan a change, run checked operations, resume a session, and load only the extensions you need.

## What it is for

Super Pi is useful for work that needs several rounds of exploration and change:

- Understand an existing repository and locate relevant files, configuration, and call paths.
- Implement a bounded change, run local checks, and keep the reasoning trail in a session.
- Explore in Plan mode before handing an accepted plan to implementation.
- Keep project context, goal state, or reviewed memories across sessions.
- Switch models, sessions, and tool scopes without leaving the terminal.

For a single prompt and a single text response, a direct model API call may be simpler. Super Pi adds an engineering workflow around the request:

| Direct model API call | Super Pi adds |
| --- | --- |
| The application assembles tool calls and context | Built-in read, search, edit, write, and Shell tools with tool-result history |
| Requests are usually independent | Sessions, resume, branches, import/export, and context compaction |
| The application implements approval | Tool policy, project trust, preflight checks, and final authorization |
| The application owns the UI and streaming state | Fullscreen TUI, selectors, progress, and result presentation |
| Provider integrations are separate | Multiple provider catalogs, stored authentication, extensions, Skills, MCP, and RPC |

These capabilities still depend on the provider, model capabilities, project configuration, and active tool policy. The selected execution mode determines whether supported tools use Windows MXC ProcessContainer; application permissions do not guarantee model output or external-service behavior.

The MXC sandbox uses **PowerShell 7**, without shell or host fallback. Tool installations are discovered from host PATH. Use `/add-dir <directory>`, `/remove-dir <directory>`, and `/dirs` to manage additional working directories. Commands and file tools directly access the authorized original workspaces; writes take effect immediately, including effects before a failure. Networking defaults to disabled; global `sandboxNetwork` or explicit session consent can enable it. See [execution environments](docs/execution-environments.md).

Sandbox `read` supports text and JPEG, PNG, GIF, WebP, and BMP images, detected by file contents. Images up to 16 MiB use a separate byte attachment and the normal inline image resizing pipeline. In CodeMode, use `await show((await tools.read({path: "preview.png"})).ref)` to display one. Shell output is capped and is unsuitable for transporting base64 image data.

## Quick start

### Requirements

- Node.js 22.19 or newer according to package `engines`; current [CI](.github/workflows/ci.yml) tests Node.js 26.13.x on Linux and Windows.
- npm.
- Default sandbox permissions require Windows x64, native MXC ProcessContainer support and PowerShell 7; see [execution environments](docs/execution-environments.md). Select host access explicitly through `/permissions`.
- A configured model provider. The word offline in the build script describes the build step; it does not mean model inference is offline.

### Build from source

In PowerShell 7:

Examples use `npm`. If PowerShell blocks the installed `npm.ps1` under its execution policy, use npm's bundled `npm.cmd` launcher for the same command. This Windows suffix is unrelated to publishing a package online; no separate repository build wrapper is needed.

```powershell
git clone https://github.com/dragonbaba/super-pi.git
Set-Location .\super-pi
npm ci
npm run build:offline
npm run superpi -- --help
```

`npm ci` installs from the lockfile and may require network access and native build prerequisites. Keep the repository `.npmrc`; do not substitute `npm update`. Once dependencies are installed, `npm run build:offline` uses the checked-in model data and builds the local package runtimes and resources into `packages/*/dist/`. It enables npm's offline mode for child builds and does not refresh the online model catalog or configure a provider. The CLI's separate `--offline` option disables startup network operations. Neither makes remote model inference local.

Swarm workers use Bun AOT by default when the build verifies the platform binary. The CLI and ordinary subagents continue to use Node. The locked optional compiler is installed by `npm ci`. No global Bun installation is required. Without a usable binary the host selects Node before dispatch. Set `SP_SWARM_RUNTIME=node` to force Node or `SP_SWARM_RUNTIME=bun-aot` to require AOT. See [Swarm runtime selection](docs/bun-aot-plan.md#本地使用).

The build respects workspace dependencies and runs at most two packages concurrently by default. Use `npm run build:offline -- --jobs 1` for serial execution or `--list` to inspect the build plan. Existing commands with npm's outer `--offline` flag still work. See the [build guide](docs/building.md) for failure handling and measured results.

Start the interactive application:

```powershell
npm run superpi
```

The supported source entry is `scripts/superpi.mjs`. It checks the built CLI and passes the repository `.sp` extensions, Skills, and prompt resources to coding-agent. Starting `packages/coding-agent/dist/cli.js` directly skips that resource assembly and is not the default path.

### Rebuild an existing checkout

After updating the source, rebuild from the repository root. If `package-lock.json` changed, run `npm ci` first to install the matching dependencies. With dependencies already installed:

```powershell
npm run build:offline
npm run superpi -- --offline --version
npm run superpi -- --offline --help
```

The launcher checks that the built CLI exists; it does not rebuild it or check whether it matches newer source. The version command reports the package version, so it alone cannot establish that a particular commit was built. A successful build followed by these CLI checks verifies the local launch path; provider access is configured separately below.

### Configure authentication and a model

After the application starts:

1. Run `/login` and choose a provider and authentication method. API keys can be saved through the interactive flow; OAuth providers use their own flow.
2. Run `/model` and choose a model for the authenticated provider.
3. To list models and check readiness without printing a credential, exit and run (OpenAI is the example provider):

```powershell
npm run superpi -- --list-models
npm run superpi -- auth check --provider openai --no-refresh
```

A model can also be selected at startup. Replace `REPLACE_WITH_MODEL_ID_FROM_THE_LIST` with an actual OpenAI model ID from the list before running this example; listing a model does not establish account access to it:

```powershell
$model = "openai/REPLACE_WITH_MODEL_ID_FROM_THE_LIST"
npm run superpi -- --model "$model"
```

Prefer `/login` for interactive credential entry. An environment variable such as `OPENAI_API_KEY` is also supported, but keep real keys out of shared commands, screenshots, and public logs.

Authentication resolution gives precedence to an explicit `--api-key` for the current invocation, then to a stored provider credential, and only then to environment variables, AWS profiles, ADC, or another provider-owned ambient source. An expired stored OAuth credential is refreshed through that provider's flow; a failed refresh does not silently fall back to another source.

Stored credentials are in `~/.sp/agent/config/auth.json`. The `auth print-api-key` and `auth print-bearer-token` commands output credentials for explicit external-client integration and are not first-login commands; avoid writing their output to logs. `auth check` checks provider readiness and can be told whether to refresh.

Anthropic's retired self-managed subscription OAuth is disabled. Use a supported Anthropic API key or another configured provider; Super Pi does not silently switch billing sources.

### Work in your own project

Start from the target project's directory so session cwd, project trust, `.sp/config`, and project context refer to that project:

```powershell
Set-Location "C:\work\my-project"
node "C:\src\super-pi\scripts\superpi.mjs"
```

Replace `C:\src\super-pi` with your checkout path. The source launcher remains the formal entrypoint.

To expose the checkout as a command, optionally run this from the repository root:

```powershell
npm link
```

Then:

```powershell
Set-Location "C:\work\my-project"
superpi
```

`npm link` creates `superpi`. It does not create `pi` or replace PowerShell's `sp` alias. The link depends on the source directory, so moving or deleting the checkout breaks the linked command.

## Core capabilities

### Code tools and project understanding

Ordinary tools run through the built-in `codemode` JavaScript tool by default in the CLI, TUI, JSON/RPC and SDK. No opt-in setting is required. Scripts use `await tools.read({path: "README.md"})`, `await callTool(name, args)` and `await show(result.ref)`; native interaction and Plan/Goal controls remain direct tools. Unsupported grammar formats use a JSON `code` parameter with the same runtime. Tool allowlists, Plan mode, authorization and cancellation still apply to every child call; `--no-tools` disables tools.

Codemode loads its isolated QuickJS Worker on first use and bounds execution, bridge traffic, state and output. Native reads provide version evidence for guarded edits within the same script; printed copies do not. Sandbox text writes/edits use `readResult.details.snapshot`, never the display reference `readResult.ref`. Bounded `setTimeout`/`clearTimeout` support awaited delays and release pending callbacks when the script ends. A failed child keeps its parent failed unless explicitly handled with `callTool(name, args, {allowFailure:true})`; policy and cancellation still apply. Successful branch-local `store` writes persist without replaying scripts; external tool effects are never rolled back. Native shell captures and MCP structured data use [a separate data interface](docs/codemode.md#原始输出与结构化数据): `readOutput` reads saved fields/pages without parsing display text or repeating completed tools. Batch related operations to amortize Worker startup. See [the usage guide](docs/codemode.md), [the default Codemode contract](docs/codemode-default-execution-plan.md) and [validation evidence](docs/codemode-default-execution-log.md).

Use `ast_search({path, pattern})` for syntax matches in one JS/TS, JSX/TSX, HTML or CSS file. For example, `db.get($KEY)` finds call expressions across formatting and reports inclusive line ranges and capture coordinates. Use `lsp_navigate` for symbol identity and `grep` for text. `find` searches paths with a glob on the ordinary host and a literal path substring in the Windows sandbox.

For a regular Swarm task or `/swarm build`, submit shared authors first, then observers and a verifier. Assign separate files to independent authors. Authors and observers run in parallel within the available slots. An optional `after` names an earlier author whose result this member needs. A verifier waits for all authors in the batch. The team dock explains queued work, including dependencies and concurrency limits.

Host searches include hidden files and normally respect ignore rules. Use `includeIgnored: true` with `grep` or `find` to include ignored generated data. On long lines, native `grep` shows the first and last match regions with zero-based UTF-8 byte positions within the line. Swarm observers and verifiers can analyze the results with CodeMode. The default model route also supports active foreground shells under the parent session policy. Host and writable sandbox shells require a route authorized for `implementer`, even when the assigned task is read-only. That assignment is a model instruction. Use the read-only sandbox when filesystem isolation is required.

The coding agent includes `read`, `grep`, `find`, `ls`, `edit`, `write`, `bash`, and, on Windows, `powershell` tools. Individual tools have their own read windows and byte/line limits; TUI folding controls what is visible on screen. These do not imply a model token budget. The separate `toolResultPresentation` pipeline requires `enabled: true`; model token-budget projection also requires a positive integer `budgetTokens`, which has no production default. Larger output can be kept in a local artifact and opened when supported. See [tool-result presentation](docs/performance/phase5b-budgeted-model-view.md) for the configuration and boundaries.

Project understanding is layered:

- Project Context uses `/project-status`, `/project-init`, and `/project-refresh` for project rules, a lightweight repository index, and context state.
- LSP tools need configured servers and provide targeted diagnostics, source-fix previews, and symbol navigation. The repository's own typecheck, build, and test remain the final authority.

File editing uses scoped reads and identity checks. Snapshots, line anchors, and batch edits help keep a change bounded; they are not arbitrary multi-file transactions or a semantic-correctness guarantee. Every write still goes through the normal permission and result checks.

### Session background tasks

In host TUI/RPC sessions, Bash and PowerShell can use `background: true` with an explicit `cwd`; the Sandbox modes currently run foreground commands only. The model sees effective capacity before submission; `/tasks` and the direct `tasks` tool manage shell and subagent work together. Shell defaults are 16 running and 64 admitted commands, configurable up to 64/256. Commands keep normal authorization, bounded results and completion notifications, and stop on session shutdown. Persistent sessions restore bounded historical results after restart; missing completion is marked interrupted, without replaying work or restoring permissions. See [background task usage and limits](docs/background-tasks.md).

### Goal, Plan, sessions, and memory

- Plan mode starts with `/plan` or `--plan` and emphasizes read-only exploration, clarification, and a complete implementation plan. It narrows the available tools until the plan is accepted.
- Goal mode uses `/goal` to manage a continuing objective, pause, resume, and completion state. Ordered Goal queues and managed-run RPC are experimental and off by default.
- Sessions support continue, resume, fork, tree navigation, naming, import, and export. Session history is local durable data; each model request still receives only the context selected for that request.
- Memory separates global memory, project memory, session search, and Skills. `/memory` provides reviewed extraction and an explicit bulk cleanup list with selection and confirmation; unselected Markdown bytes are preserved. Ordinary memory tool operations follow content checks and the current tool policy. Startup does not inject every historical memory into the system prompt.

Compaction organizes older context when the active model approaches its limit. It preserves a usable continuation boundary, but does not preserve every internal model state or promise identical behavior across providers.

The provider-native `openai-server-compaction` extension defaults `enabled` to `true`. When loaded, it operates according to its configuration, model compatibility, and trigger conditions. To disable it explicitly, set `enabled: false` in `~/.sp/agent/config/openai-server-compaction.json` or set `SP_OPENAI_SERVER_COMPACTION_ENABLED=false` (the environment variable takes precedence). See the [configuration source](packages/openai-server-compaction/src/config.ts). Remote compaction may create extra requests and cost; Auxiliary Vision is a separate integration that needs its own configuration.

### Models, extensions, Skills, and MCP

Super Pi uses the `@super-pi` package scope and the `superpi` CLI. The AI layer includes built-in providers and model catalogs, and `models.json` can define custom providers or model overrides. A model is usable only when its catalog entry, authentication, provider settings, and tool/image/reasoning capabilities permit it.

The source launcher loads repository-provided extensions, Skills, and prompt templates from `.sp/config/settings.json`. You can also use `superpi install`, `superpi list`, `superpi config`, `superpi remove`, and `superpi update` to manage resources. Extensions can add tools, commands, providers, or UI; project-local resources are subject to project trust.

MCP is an explicit integration. Configure a trusted server in `~/.sp/agent/config/mcp.json`, then use `/mcp-status`, `/mcp-tools`, and `/mcp-reload` as needed. Discovery, connection, and tool calls can add startup time, network transfer, and provider cost. Model token-budget projection of MCP results has the same explicit `toolResultPresentation` enablement and `budgetTokens` requirements described above; it is not a default for every remote result. Failed calls are not automatically replayed.

### Questions, permissions, and failure recovery

When the model needs a decision about material ambiguity, conflicting requirements, or a preference that cannot be inferred, it should call `ask_user`. The tool displays the question and waits for an explicit option or text answer; dependent business calls do not start before the answer. A prose question such as “please confirm” does not create the same boundary, and a disabled tool or unavailable UI does not count as an answer. An answer is not file, Shell, or external-service permission.

Start with `superpi` and use `/permissions` to select read-only or sandbox read/write (default) in MXC, or one of three host modes: restricted, restricted with Auto approval, and full access. Host access requires an explicit choice. Switching preserves the conversation and drains the previous runtime. See [permissions and execution limits](docs/execution-environments.md) for workspace access, supported tools and migration. Project extensions and provider code still run in the host application.

Resuming the same session on the same machine restores its explicitly selected permission mode and working directories. New, forked, imported, and copied sessions do not inherit that authority. Legacy transcripts alone cannot authorize host execution; select the mode once after upgrading to establish the local record. The former `add_workspace` / `remove_workspace` commands and old `/permissions` subcommands are retired in the interactive native runtime; use the commands above.

A long `node -e` script is not rejected merely because of its length. A one-off script that can be passed reliably can run directly; complex quoting, repeated maintenance, or multi-part scripts may be clearer as an explicit file or supported stdin input. Writing a file is not a way around authorization: the file write and the execution still have their own checks.

### Images and terminal modes

Pasting a media path leaves it as text. To inspect a local recording, ask the agent to discover `read_media` and specify a time range. Mono or stereo PCM16 WAV works directly. Installed FFmpeg tools with file descriptor support can inspect tracks and convert other audio clips to mono PCM16 at 16 kHz. For video, request [time-stamped frames and optional audio](docs/codemode.md#视频片段). Only a supported route can receive the [shown clip](docs/codemode.md#音频引用). The session can retain those bytes.

To attach a short mono or stereo PCM16 WAV directly in the TUI, run `/audio "clip.wav"` while idle. Enter a question and press Enter to send it with the selected file. Use `/audio-clear` to cancel. This requires the built-in media reader, an active read policy and an official GPT-6.3 Astra route. [Attachment limits and retries](docs/codemode.md#音频附件).

Images first enter an input draft and become part of the model request only after submission. If the active model accepts images, Super Pi can send them according to provider capability. For a text-only model, optional Auxiliary Vision can ask a configured vision-capable model for a description. Auxiliary Vision needs its own model and credentials and may create an additional service call.

The interactive TUI always runs fullscreen on the terminal's alternate screen, so each frame only lays out the visible viewport. The former `tuiMode` and `fullscreenExitOutput` settings are ignored and `--tui-mode` only prints a warning. `--mode json` supports non-interactive output and `--mode rpc` targets embedded hosts; the RPC protocol, client, and server packages are experimental, and the server package does not provide a standalone coding-agent service. Ordinary path paste, internal text selection, and image drafts are separate inputs; the project does not promise native Explorer file-drop handling.

Scrolling up shows `↓ Back to bottom · Esc`. Click it or press Escape to follow new output again while preserving the input draft. The transcript scrollbar owns the rightmost column: with the default `fullscreenScrollbar: "auto"` it appears while scrolling or while the pointer hovers that column; pressing the thumb drags it, and pressing elsewhere in the column jumps there and keeps dragging. `"always"` keeps it visible and `"hidden"` gives the column back to text. Exiting restores the pre-session terminal and leaves only a resume hint.

## Configuration and data

| Location | Purpose |
| --- | --- |
| `~/.sp/agent/config/settings.json` | Global tools, UI, resource, and runtime settings |
| `~/.sp/agent/config/auth.json` | Stored provider API-key and OAuth credentials; never commit |
| `~/.sp/agent/config/models.json` | Custom providers, model catalogs, and capability overrides |
| `~/.sp/agent/config/mcp.json` | Global MCP server configuration |
| `~/.sp/agent/` | Sessions, memory, caches, model catalog state, and other runtime data |
| `<project>/.sp/config/` | Trusted project settings and extension configuration |
| `<project>/.sp/extensions/`, `<project>/.sp/skills/`, `<project>/.sp/prompts/` | Project-local resources, subject to trust and startup flags |

`SP_CODING_AGENT_DIR` changes the global agent data root, and `SP_CODING_AGENT_SESSION_DIR` changes the session root. Do not commit `auth.json`, session JSONL, MCP headers, or model request content.

Resource management commands:

```powershell
npm run superpi -- list
npm run superpi -- config
npm run superpi -- config --local
```

`config --local` edits the current project's resource settings. Project-local resources still need a clear trust decision. `--no-extensions`, `--no-skills`, `--no-context-files`, `--no-tools`, `--tools`, and `--exclude-tools` can narrow one run without changing global authorization.

## Context efficiency and performance design

Super Pi's performance work uses explicit boundaries:

- Streaming updates, tool progress, and interactive events use bounded queues, backpressure, or coalescing instead of unbounded Promise accumulation.
- Presentation caches invalidate on meaningful changes; owners release their references on session switch, cancellation, and dispose.
- Tool read windows, byte/line limits, and TUI folding serve different purposes. Model token-budget projection requires explicitly enabled `toolResultPresentation` and a positive integer `budgetTokens`; artifact/continuation paths are available where supported.
- Frequent syntax checks use top-level fixed regex modules and existing parse facts; hot-path gates prevent accidental extra scans.
- Cancellation, timeout, and failure paths preserve actual execution state instead of rewriting unknown side effects as “not executed”.

These are design and maintenance constraints, not an all-path zero-allocation, fixed-frame-latency, or never-leaks promise. Before changing provider streaming, tools, TUI, terminal frames, or large-result processing, read the [hot-path allocation contract](docs/performance/hot-path-allocation-contract.md) and provide reproducible evidence.

The home page does not present isolated microbenchmark numbers. Heap delta, sampled allocation, token estimation, and provider billing are different measurements.

The footer's `CH%` uses the latest assistant response's reported cache reads divided by its normalized prompt tokens; `/session-status` uses cumulative token-weighted usage. Missing provider cache reports cannot establish the actual server hit rate. Optional **Cache overlap estimates** (`showCacheMissNotices`, off by default) show length-only upper bounds, with repeated content and cache causes explicitly unknown. They do not infer expiry or money saved.

Footer usage totals cover the whole session and update from newly appended entries. Optional overlap estimates follow the active branch and rebuild after explicit context changes. Full summaries and transcript rebuilds still scan their required history; see the [incremental statistics validation](docs/performance/pf05-incremental-stats-validation.md) for scope and measurements.

Prefix diagnostics reuse identical work within one manifest build while observing every actual provider dispatch. Mutable schemas and context are rebuilt rather than cached across requests without a reliable version. Terminal shutdown preserves input drain, final output and resource cleanup; repeated Sandbox close calls share their completion. The [performance validation plan](docs/super-pi-performance-followup-plan.md) links the measurements and remaining limits, including native-terminal/provider checks that cannot be inferred from local microbenchmarks.

## Security, privacy, and known boundaries

Configuration, sessions, and some memory are stored locally, but that does not mean input always stays on the machine. Prompts, tool schemas, file excerpts, tool results, and images may be sent to the selected provider; configured MCP servers receive the calls and data sent to them. Review provider, MCP, extension, and environment trust before use.

Permission rules and project trust are application controls. The first two permission modes additionally isolate supported file and command tools in MXC ProcessContainer. Full host access permits explicit edits to external files and workspace metadata while retaining explicit denials, file-version checks and sensitive deletion protections; it does not restore old `full-access` grants. “Not executed” means a trusted pre-execution refusal; a backend failure after start must be understood from its actual result.

Compaction reduces direct visibility of some older history. Memory and Project Context each have their own bounds and activation conditions; neither promises to understand an entire repository automatically or remember every session forever. Auxiliary Vision needs separate configuration. Provider-native compaction follows the extension's configuration and compatibility conditions, with `enabled` defaulting to `true` as described above. Both can create extra service calls and cost.

## Documentation, development, and contribution

- [Documentation index](docs/README.md): task-oriented links for users and contributors.
- [Model capability reference](docs/model-capabilities.md): model input, tools, reasoning, context, and provider capabilities.
- [Coding-agent notes](packages/coding-agent/README.md): fullscreen behavior, PowerShell, and runtime details.
- [AI/provider API](packages/ai/README.md): providers, models, auth, tools, and images.
- [NOTICE.md](NOTICE.md): provenance, authors, and license notices.

Common source checks:

```powershell
npm ci
npm run check
npm run build:offline
npm test
```

`npm test` includes the unit, hot-path invariant and provider-contract suites plus the memory workspace once. `test:unit`, `test:hot` and `test:contract` select subsets for focused work; they are not extra gates before the full suite. The runner logs each file's start, exit and wall time, gives each child an isolated offline HOME/agent/session environment, and enables GC for the ownership regressions that require it. See [test execution and optional measurements](docs/testing.md) for the boundary between regression coverage and benchmarks.

Development scratch files belong under `.task-tmp/<task-id>/`: logs, temporary fixtures, caches and resource manifests. Preserve acceptance evidence in `docs/` or `docs/evidence/`, then remove a task's recorded scratch files after its processes and handles have closed. Check for active tasks before emptying the shared directory. Deleting completed scratch data does not remove `packages/*/dist/`, installed dependencies in `node_modules/`, or runtime data in `~/.sp/agent/`; later tasks recreate their own temporary directories. See [AGENTS.md](AGENTS.md) for ownership and cleanup rules.

For documentation, start with Markdown, links, commands, and fact checks. For production changes, select tests by impact. Read the performance contract before changing a hot path; a single timing or heap number is not lifecycle evidence.

## Upstream relationship and versions

Super Pi was originally derived from [Pi](https://github.com/earendil-works/pi) v0.84.1. It is maintained independently with the `@super-pi` package scope, `superpi` command, and `.sp` data directory. It is not an official Pi distribution and does not inherit the upstream release channel. See [NOTICE.md](NOTICE.md).

Super Pi core packages are currently **1.0.0**, with independent versioning. The selected [Pi 1.5.0 implementation](docs/upstream-pi-1.5.0-implementation-plan.md) and the subsequent [H00–H10 history follow-up](docs/upstream-pi-history-followup-plan.md) have been merged as of **2026-11-04**. The follow-up records the individual PRs, review and CI results, performance evidence, and cleanup status.

The [Pi 1.5.0 assessment](docs/upstream-pi-1.5.0-diff-assessment.md) is a fixed historical comparison, not a continuously updated upstream release tracker. The history inventory's 1,150 source records do not represent 1,150 fixed defects or a complete semantic audit. V01–V04 and other unverified entries remain open; feature candidates require separate product decisions. Paid background cache warming remains off by default.

## License and responsible use

This revision is licensed under **[GNU GPL v3.0 only](LICENSE)** (`GPL-3.0-only`). Distribution of covered modified versions or binaries must satisfy the applicable license, notice, and Corresponding Source obligations. Proprietary redistribution that withholds required source or recipients' GPL rights is not permitted.

The project opposes unlawful use, unauthorized access, infringement, and other abuse. This is a project position, not an additional GPL field-of-use restriction. GPL permits commercial use; private modifications, internal use, and merely operating a network service do not automatically require public source disclosure. Using Super Pi to write your own project does not by itself change that project's license.

The change does not revoke earlier MIT grants. Upstream MIT portions and their copyright notices are retained. See [NOTICE.md](NOTICE.md) for scope, distribution guidance, provenance, and reporting. Before contributing, read [AGENTS.md](AGENTS.md), the relevant package notes, and the performance contract.
