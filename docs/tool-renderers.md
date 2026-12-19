# Independent tool renderers

`pi.registerToolRenderer((toolName, next) => renderers)` chooses how a tool row
looks, including historical tools whose extension or MCP server is unavailable.
It does not add tools to the execution registry, activate tools, expose tools to
the model, bypass tool selection, or enable MCP.

```ts
import type { ExtensionAPI, ToolRenderers } from "@super-pi/coding-agent";
import { Text } from "@super-pi/tui";

export default function (pi: ExtensionAPI) {
  const fallback: ToolRenderers = {
    renderCallStability: "args-only",
    renderCall(_args, _theme, context) {
      return context.lastComponent ?? new Text("Archived MCP call", 0, 0);
    },
    renderResult(result, _options, _theme, context) {
      const text = context.lastComponent as Text | undefined ?? new Text("", 0, 0);
      text.setText(result.content.filter(part => part.type === "text")
        .map(part => part.text).join("\n"));
      return text;
    },
  };
  pi.registerToolRenderer((toolName, next) =>
    next() ?? (toolName.startsWith("mcp__") ? fallback : undefined));
}
```

Resolvers run in extension load order, then registration order within each
extension. `next()` returns the remaining resolvers' choice, falling back to the
registered tool definition. `next() ?? fallback` fills a missing tool; returning
your renderer before calling `next()` overrides the existing choice. Returned
objects are used as supplied; spread `next()` explicitly if you want to inherit
its rendering fields. Existing built-in per-slot fallbacks still apply.

The public `ToolRenderers` type includes `renderCall`, `renderResult`,
`renderShell`, `renderCallStability` and `collapseCallOnResult`. Call/result
contexts, shared row state and `lastComponent` have the same behavior as on
`registerTool`. Call rendering is dynamic unless marked `args-only`; only opt
in when execution state, result changes and presentation settings cannot change
the call component. Reuse components and avoid repeating expensive work on
progress updates.

By default each call to `renderResult` gets independent result and options
objects. If the renderer only reads them synchronously, import
`borrowResultInputs` from `@super-pi/coding-agent` and register
`renderResult: borrowResultInputs(renderResult)`. The helper marks that exact
function wherever it is used. The host can then reuse a result view per tool
row and share frozen options. Never mutate either object or retain it in state,
a component, a closure or asynchronous work. The host clears the view on return
or error. Reentrant calls get independent inputs. `ToolRenderContext` remains
an independent snapshot on every invocation.

`context.outputPad` supplies the transcript's horizontal padding (0 or 1).
The default tool shell applies it; `renderShell: "self"` renderers should apply
it themselves, using `context.outputPad ?? 1` for legacy contexts. Reused `Text`
and `Box` components can update padding with `setPaddingX()`. Changing the setting
refreshes existing tool rows, including args-only call renderers. HTML renderer
contexts use the export default of 1.

Resolvers must be synchronous. Call `next` only during the current resolver
invocation; do not save it for later. Nested resolution and repeated `next()`
calls are supported. A throwing or invalid async resolver emits an extension
error and falls back to the registered tool. An extension can register up to 64
resolvers; recursive resolution is bounded to 128 frames. Registration after a
failed load or invalidated session is rejected.

Resolution occurs when a tool row is created or history/export is rebuilt, not
on each progress update or frame. Existing rows keep their selected renderer;
new registrations apply to subsequent rows and rebuilds. An explicit `read`
override uses an individual tool row instead of the compact read group. A
Codemode override replaces its specialized tree; otherwise nested calls retain
the existing compact tree presentation.

`session.getToolRenderers(name)` is the presentation lookup.
`session.getToolDefinition(name)` retains its execution-registry semantics.
HTML exports use the same resolver chain; the legacy `getToolDefinition` option
on `createToolHtmlRenderer` remains supported. Explicit overrides also supersede
the built-in bash/read/write/edit/ls HTML templates; without an override those
tools keep their existing templates. Call-only and result-only overrides work.
Each exported tool-call ID selects its renderer once; override detection, call
and result rendering share that selection, including an undefined selection.

`context.durationMs` is the final tool execution duration in milliseconds. It
measures the actual `execute()` call, including awaited child calls, and excludes
preflight checks, later progress draining and result hooks. It is available for
completed executions (including failed or aborted executions) in live rows,
restored history and HTML result renderers. It stays `undefined` during progress,
for calls that never executed, and for old records without a duration; `0` is a
valid measured value. The producer's result object is not modified.

Assistant messages also persist an optional `durationMs`, measured with a
monotonic clock from response-stream creation to completion or failure. Existing
measurements are preserved when streams are forwarded. Responses predating the
stream, such as later-fetched deferred responses, remain untimed. These fields
are available in local messages, SDK events and extension contexts; the separate
server protocol v1 projection does not transmit host timing metadata. Default
tool labels and compact read/Codemode layouts are unchanged.

Both `AssistantMessageEventStream` and structurally compatible plain `EventStream`
implementations time assistant results. Completing a response creates a shallow
message envelope with the measurement and, when applicable, a terminal event
envelope pointing to it. Frozen provider messages/events are supported; their
content and usage are not copied or mutated by timing. Deltas retain their original
identity, and the terminal event's message is the same object returned by `result()`.
