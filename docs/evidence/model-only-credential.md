# Resolving CLI credentials by model

The built CLI returned the synthetic key with an explicit provider but reported an unknown model when the provider argument was omitted. Model-only lookup used stored credential membership and missed providers configured by environment or models.json.

Candidate selection now also consults the runtime's existing configured-provider snapshot. The credential read, OAuth minimum validity and credential kind checks still use the normal request-auth path. Discovery adds a set lookup per candidate outside interactive and provider streaming paths.

Run `npm run build:offline` and `node --test tests/model-only-credential.test.ts`. The CLI regression runs in an isolated agent directory using synthetic environment, models.json and stored OAuth credentials. It checks disambiguation, unknown models, both credential kinds, and empty stdout on failure.
