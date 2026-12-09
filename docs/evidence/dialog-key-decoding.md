# Terminal input in dialogs and tree search

An xterm modified quote and a Kitty shifted letter were missing from tree search. Dialog fields also interpreted modified backspace as printable DEL. Both entry points now decode terminal text after matching configured shortcuts. Shifted backspace and delete use the ordinary configurable deletion actions. Deleting from the end of the tree query removes the full grapheme. Kitty functional codes follow the [keyboard protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/#functional-key-definitions).

A keybinding manager parses its resolved configuration when created or reloaded. In 100 ordinary insertions, splitting shortcut IDs on the input path fell from 2,900 calls to zero. All 100 replaced descriptors were collectible with the manager still alive. In a 7,500-edit/render run, ordinary input produced 15,000 text units and 480,000 rendered units both times, used 46 ms CPU both times, and peaked at 2.04 MB above baseline. A Kitty sequence used 46/47 ms CPU before/after with identical text. All tracked input and manager owners were collectible.

On the 20,000-frame production alternate-screen benchmark, p95 was 0.0339/0.0335 ms, sampled bytes per frame were 9,317/9,318, and peak RSS was 146.5/147.4 MB before/after. Disposal cleared all tracked render references on both versions. These results describe a single Windows host using encoded key fixtures.

Run `node --test tests/tui-dialog-key-decoding.test.ts tests/keybindings-json-schema.test.ts tests/tui-dialog-screen-options.test.ts` after the offline build. Run `npm run bench:tui-frame-allocations` for the stable-frame comparison.
