# LSP code actions on Windows

Super Pi could resolve deferred edits but omitted literal code actions from its initialize request. In a local Rust workspace, rust-analyzer 1.97.1 returned zero actions for the complete document with the old capabilities and five with literal support enabled. Its WorkspaceEdit also used a lowercase Windows drive in the document URI, which the old exact-match collector discarded.

Initialization now advertises the action kinds the client can receive. Both WorkspaceEdit representations accept a Windows drive letter in either case and a literal or percent-encoded colon. The remaining URI path still matches exactly. On the Rust probe, the collector found one edit for “Change visibility to pub(crate)”. Applying it produced a source file that passed `cargo check --offline`.

The regression exercises a server that only resolves a source fix after negotiating literal and edit support. It checks the preview and original file, alongside drive aliases, differing directory case and unrelated drives. Rerun with `node --experimental-strip-types --test tests/lsp-validation-scope.test.ts` following the offline build.
