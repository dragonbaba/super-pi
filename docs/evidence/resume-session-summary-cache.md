# Reopening the session picker

Reopening /resume reparsed unchanged session files. Both resume selectors now reuse summaries after opening the file and checking its identity, size and nanosecond modification/change times. Only files stable across the scan enter the cache. Picker data stays scoped to the interactive instance or CLI selection and is capped at 256 rows of at most 16 Ki UTF-16 code units each.

On Windows, seven paired warm listings of 32 synthetic files with 16 messages of 16 Ki characters each returned deeply equal sorted rows. Median wall time was 10.82 ms without reuse and 0.85 ms with reuse. JSONL parses fell from 544 to zero. Cold scans and disk persistence are outside this measurement. This change runs on picker loads, outside frame and progress delivery.

The regression covers caller mutation, cross-scope hits, external append, append during a scan, replacement, rename and deletion. Run `node --expose-gc --test tests/session-cwd-identity.test.ts tests/session-selector-deletion.test.ts` (13 passed). Typecheck and the 12-package offline build passed.
