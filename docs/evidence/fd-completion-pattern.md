# Completing filenames beginning with a dash

In a local Git repository, the installed fd returned no suggestion for `@-test`. The query `@-u` also suggested an ignored file. Both inputs went through the normal autocomplete provider.

The fd invocation now ends its options before the search pattern. The same fixture returns the visible dash-prefixed files, preserves ordinary and scoped completion, and respects the repository ignore file. The change adds one fixed argument per nonempty fd search outside the render path.

Run `node --test tests/fd-completion-pattern.test.ts`. The argument test runs without fd. The result-set test uses an installed executable and skips when one is unavailable.
