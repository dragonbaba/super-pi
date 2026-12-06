# Shell arguments inside CodeMode

A JavaScript template containing a Bash variable expansion tried to read an undefined JavaScript variable before dispatch. A separate shell call supplied a duration in milliseconds to the seconds-based timeout field and failed validation before process discovery.

The tool descriptions and guide show how ordinary JavaScript strings preserve shell expansions and how to express a duration in seconds. The built-in local shell's over-limit diagnostic includes the input value, interpreted unit, maximum and conversion. The timeout policy is unchanged.

Run `node --experimental-strip-types --test --test-name-pattern="ordinary JavaScript string leaves|invalid timeout is classified" tests/codemode-session.test.ts tests/shell-common-compatibility.test.ts`. The session test checks zero calls on the JavaScript reference error and the expected output from one Bash call after correction. The shell regression checks the rejection before shell discovery with 2,400,000 seconds.
