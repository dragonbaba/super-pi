# Unclosed interpolated strings

A CodeMode script opened a JavaScript template with a backtick and ended the argument with a double quote. QuickJS reported an unexpected end of string at the end of the interpolation. Compilation stopped before any child tool ran.

The compile diagnostic preserves the VM reason and byte position. For a clipped line with this error, the source excerpt shares its existing budget between the reported position and the line ending. The earlier excerpt omitted the mismatched final quote in a long Unicode fixture. The session regression checks that both ends are visible, the excerpt preserves surrogate pairs, and the malformed script executes zero child calls. Changing its final delimiter allows one successful read.

Run `node --experimental-strip-types --test --test-name-pattern="function creation errors|mismatched template delimiter|pre-execution syntax failures" tests/codemode-runtime.test.ts tests/codemode-session.test.ts`.
