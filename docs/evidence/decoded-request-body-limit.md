# Decoded request body limits

A Chat Completions fixture returned HTTP 400 with `decoded body exceeds 50331648 bytes`. The shared retry policy interpreted three digits inside the byte count as HTTP 503. With two retries enabled, an unchanged request could run three times.

The classifier now recognizes decoded byte limits and routes the error through the existing request-size recovery policy. If the image budget can reduce the request, the session can try once with a smaller body. Text-only requests get guidance to reduce input or compact explicitly. Real throttling retains its bounded retry behavior.

The SDK fixture classified HTTP 400 and 413 as size failures and HTTP 429 as throttling. The session fixture captured one text-only upload and its size guidance. This change runs at error settlement outside rendering and streaming hot paths.

After an offline build, run `node --test tests/provider-retry-policy.test.ts tests/request-image-budget.test.ts tests/request-image-budget-session.test.ts`. The fixtures exercise local SDK and session code without a paid provider call.
