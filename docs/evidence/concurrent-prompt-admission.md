# Concurrent prompt admission

Two calls to the session prompt API in the same tick used to start separate preflights. The user request succeeded but a follow-up rejected with “Agent is already processing”; only one request reached the offline provider.

The session checks for an admitted run again after asynchronous preparation and at Agent admission. An explicit steer or follow-up can join that run. Concurrent preparations can invoke startup hooks independently. Only the admitted user prompt consumes next-turn context and publishes hook results. A shell completion arriving during a blocked or failed startup can start its own run. Ordinary idle image submission keeps its recovery draft if another caller wins.

The same two-call fixture now fulfills both promises and sends two provider requests for follow-up. The tests check steering, follow-up, reentrant shell completion, single delivery of context, and the subsequent user turn. These paths run at explicit input or task completion. They add no work to frame rendering or provider deltas.

Run `node --test tests/concurrent-prompt-admission.test.ts tests/github-review-regressions.test.ts tests/custom-message-ordering.test.ts`.
