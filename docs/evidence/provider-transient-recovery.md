# Recovering from transient provider stops

The Google SDK returned partial text and a `MALFORMED_RESPONSE` finish reason. The adapter produced an unhandled-reason error. Neither it, a gateway's upstream SSE failure, nor Bedrock's formatted token throttle entered the existing bounded retry policy. A session with one previously completed fixture tool stopped after two requests instead of finishing on the third.

The shared classifier now recognizes the provider's terminal-event wording. Google preserves the raw reason and partial text on its failed message. Quota, non-retryable validation, cancellation and retry budgets keep their existing priority. The full-session gateway case saw three requests, exactly one tool effect, and the completed tool result on the recovery request. Error classification runs at settlement, outside normal provider-delta and TUI hot paths.

Run `node --test tests/provider-retry-policy.test.ts tests/mistral-transient-retry.test.ts tests/pi087-length-recovery.test.ts` after the offline build. The Google and gateway checks use local SDK fixtures. The Bedrock case uses the adapter's formatted exception text. No external provider call is required.
