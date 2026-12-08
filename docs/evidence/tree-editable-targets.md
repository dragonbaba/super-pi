# Tree navigation to editable messages

Selecting a user message at the current leaf used to leave the editor empty. Selecting an ancestor put its text in the editor but the abandoned-branch summary omitted that message. Session and interactive navigation now use the parent as the destination for user and custom messages, including a null parent. Extensions still see the selected ID. The preparation event includes the chronological entries leaving context and their actual common ancestor.

Tests drive the real selector and session with current leaves, a root, an ancestor, a sibling branch, extension cancellation and a summary. A 16,000-entry in-memory session selecting an ancestor halfway back returned the same 800,000 entries over 100 operations on both algorithms. Both read 200 paths. The old collector made 800,000 additional entry lookups; the new collector made zero. In one Windows run CPU was 94/47 ms, p95 1.07/0.51 ms, sampled peak heap above baseline 25.7/20.2 MB, and post-GC change was within 76 KB for both. These are explicit tree selections; frame rendering and cursor updates are unchanged.

Run `node --test tests/tree-navigation-editable.test.ts tests/provider-contract/branch-summary-options.contract.test.ts`.
