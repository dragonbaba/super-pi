# WSL image paste and Git branch updates

When the WSL environment markers were absent, the clipboard checked the kernel for each paste, the keymap omitted Alt+V, and the footer missed Windows-mounted repositories. A synthetic Linux process with a WSL2 kernel string reproduced all three behaviors.

Clipboard access, default keybindings, and Git watcher setup now share one kernel result per process. Explicit WSL markers require zero kernel reads. Fifty clipboard checks, keymap initialization and two watcher setups without markers require one read in total. The mounted fixture uses HEAD polling and the native Linux path uses the directory watcher. Rendering and keyboard dispatch use the existing paths.

Run `node --test tests/wsl-terminal-defaults.test.ts` with the built workspace dependencies. The fixture uses a real temporary Git HEAD and simulated platform metadata. Native WSL terminal input and Windows mount events require a WSL installation.
