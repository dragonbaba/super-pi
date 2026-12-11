# Goal restoration on long session branches

Session start and post-compaction restoration previously materialized and reversed the active branch, then filtered all entries once for canonical state and again if only legacy records were present. The current session API provides indexed parent lookup. Restore walks ancestors newest first and stops at the first canonical record. A newer legacy record is retained only as a fallback. Older hosts retain their branch/entries API path.

On Windows, using the same in-memory SessionManager with 49,999 noise entries and one final custom entry, the previous and current implementations returned equal states. After 10 warmups, elapsed milliseconds for 100 restores were:

| Final record | Previous | Current |
| --- | ---: | ---: |
| Canonical | 144.89 | 0.06 |
| Legacy | 176.15 | 97.86 |
| Noise | 154.90 | 96.82 |

The deterministic regression creates 10,000 noise entries and diverging branches. A canonical leaf requires zero parent lookups, and a canonical parent below a legacy leaf requires one. Neither materializes the branch. The fallback may still scan every ancestor. No persistent cache is retained. Measurements cover restore only, outside frame and provider hot paths.

Run `node --experimental-strip-types --test tests/goal-state-restore.test.ts` after the offline build.
