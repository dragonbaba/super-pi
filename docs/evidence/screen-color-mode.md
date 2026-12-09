# ANSI colors under GNU Screen

The dark theme emitted RGB foreground sequences when TERM was `screen-256color` and the outer terminal supplied `COLORTERM=truecolor`. Super Pi now emits indexed colors in that environment. A Screen TERM ending in `-direct` or `-truecolor` selects RGB. The tmux branch still uses the attached client's capabilities.

Run `node --test tests/screen-color-mode.test.ts` after building. The fixture checks actual theme output and the process capability cache. Color detection runs during setup. The test simulates the environment and does not exercise a physical GNU Screen display.
