# Embedded backtick before a semicolon diagnostic

An unescaped backtick in embedded text can close a JavaScript template early. QuickJS can then report `expecting ';'` at the next token. The Unicode session fixture reproduced that diagnostic at byte column 13 with zero child calls.

CodeMode uses the existing byte-column mapping to check the character immediately before the token on the reported line. If it is a backtick, the diagnostic suggests checking whether it belongs to embedded text. An unrelated missing semicolon on a line with an earlier template gets the original diagnostic. Using an ordinary quoted JavaScript string preserves the exact embedded line and allows the expected child call.

Run `node --experimental-strip-types --test --test-name-pattern="semicolon diagnostic immediately" tests/codemode-session.test.ts` after the offline build. The runtime and session suites passed all 175 tests.
