# Credential command recovery

A failed credential helper populated the bounded command cache with an undefined value. Restoring the helper left subsequent credential reads unavailable for the life of that entry. Only successful, nonempty output now enters the existing 32-entry cache.

The AuthStorage regression changes a synthetic helper from nonzero exit to empty stdout and then success. A fourth credential lookup uses the cached success. The helper runs three times. The success assertion failed on the previous code. No real credential or provider is involved.

Run `node --experimental-strip-types --test tests/config-command-cache.test.ts`. This change runs during configuration resolution and adds no per-delta, rendering or progress work.
