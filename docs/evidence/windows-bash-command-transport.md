# Windows Git Bash command transport

On Windows with Git Bash, the built-in local Bash backend returned one line break for `echo\necho`. A 10,000-character echo lost its final `echo DONE` and produced only 8,182 output characters. Both processes reported exit 0.

The launcher now receives fixed arguments and retrieves the script from a per-launch environment variable. The shell removes the variable before executing the script. Foreground execution, Windows Job dispatch, the Node execution environment and synchronous configuration commands share the launch helper. Explicit stdin and argv configurations retain their transport. Shell startup is outside the per-output and TUI render paths.

Run `npm run build:offline`, then `node --test --test-name-pattern="Windows Git Bash|shell invocation" tests/shell-common-compatibility.test.ts` on Windows with Git Bash. Both direct and managed processes must produce two line breaks, report all 10,000 characters in the payload and preserve a requested exit status of 23. The harness and configuration tests check the final marker. Run `node --test tests/shell-incident-launcher.test.mjs` for end-to-end launcher, heredoc and approval coverage.
