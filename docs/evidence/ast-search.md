# Read-only structural search

At `a305255c7` the host and sandbox file catalogs had path and text search. No built-in could match a call shape. In the session manager and resource loader, text search for `.map(` yielded 26 candidate lines. An independent TypeScript compiler traversal found nine direct filter→map expressions (including nested chains). The structural matcher returned the same nine ranges. Symbol references address a different question. The unchanged host find accepts globs; the sandbox find accepts a literal path substring.

`ast_search({path,pattern})` analyzes one UTF-8 JS/TS, JSX/TSX, HTML or CSS file. Ranges include both endpoint lines. Capture coordinates are 1-based with an exclusive end. File search and batch composition remain available through existing tools. Use `$NAME` for one syntax node and `$$$ARGS` for an argument sequence. Results identify clipped output and source syntax errors. To bound native node boxing, matches wider than the text budget report the whole match and omit sequence capture endpoints. The language-specific matcher interprets metavariables, including CSS property patterns. One-shot host children and sandbox file workers release parser state on exit. MXC loads its platform addon into the read-only tools mount on first use. npm reports 8.1 MB unpacked for the Windows x64 addon.

## Model comparison

OpenAI Codex gpt-6.2-sol, high, separate synthetic sessions. In two reversed tool-selection probes each, the model chose host find for paths, grep for literal text and LSP for symbol identity. It chose ast_search for both shape questions when present. These were selection questions. The actual execution comparison used the SDK, CodeMode VM, real read/grep, and either the existing tool descriptions (A), extra grep guidance (B), or the production AST definition (C). No provider bypass or mocked model output. Two 18-line controls needed only one read with or without the prototype.

For the larger fixture, use 1,800 JS declarations containing an unrelated map call, insert one single-line and one multiline filter→map expression at 82 and 721–723, plus a quoted lookalike, comment and reversed chain. For a second task put collect(new Set(...)) at 1004 and 1531–1533, with a second-argument call and text lookalikes. Ask only for inclusive start/end lines. All three arms returned both correct pairs in both repetitions.

| Task | A model requests | B model requests | C model requests |
| --- | --- | --- | --- |
| filter→map | 7, 6 | 5, 7 | 6, 8 |
| collect(new Set(...)) | 6, 6 | 5, 5 | 4, 5 |

C used ast_search on the first business call in all four final runs. Additional confirmation reads and discovery still varied. The repeatable gain is precise structural results, and fewer round trips on the nested-call task. The chain task establishes no general latency saving.

## Performance and verification

An installed OMP matcher used about 10 ms for native module loading and 8.4 / 4.7 ms for the first query on these two files; five warm runs had medians of 6.1 / 4.5 ms. This measures its backend only. The Super Pi worker uses the packaged ast-grep Node addon. On a dense 360,000-byte input of 60,000 calls, eager native findAll used a match array proportional to the full result, 235 ms CPU and 131.1 MiB peak RSS growth. Bounded subtree traversal preserved the first 200 ranges, explicitly reported omitted hits, and used 171 ms CPU and 69.5 MiB growth. On the real 63,091-byte session-manager file, all five ranges were returned in both runs (16 / 15 ms CPU). Process heap and native source trees are released on child exit. No model delta or terminal frame path is changed.

Run `node --import tsx --test tests/ast-search.test.ts tests/mxc-file-worker.test.ts tests/session-execution-profile.test.ts`. On Windows build offline, set `SUPERPI_MXC_LIVE=1` and `SUPERPI_SANDBOX_USE_DIST=1`, then run `node --import tsx --test --test-name-pattern="live MXC (read-only|sandbox-write): PowerShell" tests/mxc-workspace-live.test.ts`. The live cases call ast_search on an additional workspace in both modes and verify the capture range and owner cleanup.
