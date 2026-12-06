# Background task visibility

A short background shell exited while another was still working. The CodeMode summary labeled admission as completion and the completed task's card gave no indication of the remaining work.

Shell admission now carries its task ID through the model summary and TUI replay. The live task owners count queued and running background work by kind; foreground work enters the counts only on transfer. Completing or cancelling one task preserves the others. The permission row changes on task transitions and clears when drained. No render callback reads a task list or task history.

The statusline caches one width- and revision-dependent projection per footer, bounded to 256 rows and 16,384 UTF-16 units. Invalidating or disposing releases the rows. A 1,000-frame stable active-footer regression checks array identity and zero additional text coloring. It also checks resizing and a change from two running shells to one. An older host without a revision renders from its live map.

On Windows with Node 26.13, the same 20,000-frame production-alt fixture before/after measured 9,367/9,361 sampled bytes per frame, p95 0.0351/0.0358 ms, peak RSS 151,371,776/156,950,528 bytes and post-disposal GC heap 24,695,080/24,680,416 bytes. Both released all cached rows and sources. This general frame workload is separate from the active-footer regression. The queue-only run measured 117 sampled bytes per frame. No polling, progress listeners, or per-frame callback allocations were added.

Rerun `npm run bench:tui-frame-allocations`, `npm run bench:tui-frame-queue-allocations`, and `node --experimental-strip-types --test tests/background-shell-tasks.test.ts tests/codemode-session.test.ts tests/statusline-host-compatibility.test.ts tests/footer-session-scan.test.ts` after the offline build.
