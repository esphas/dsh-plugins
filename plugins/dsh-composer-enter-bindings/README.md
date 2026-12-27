# Composer Enter bindings

A small DeepSeek Harness plugin that makes the conversation composer's Enter behavior configurable.

## Local development

Link the absolute path of `.local-releases/dsh-composer-enter-bindings/` once, not the source tree. Develop in `plugins/dsh-composer-enter-bindings/`. No compilation is needed. For a release, increment the version, run `node --test`, then `pnpm pack`.

Use the [repository update queue](../../README.md#4-windows-desktop-按需重启更新) for every Windows Desktop update, including a single shortcut change. The Agent checks the archive and stages its `package/` contents in `.local-releases/dsh-composer-enter-bindings.next`. The packaged [smoke test](scripts/smoke-linked.mjs) checks key mapping and client behavior. The shared validator checks the `composer-enter-bindings` Host entry using a temporary linked profile. `engines.dsh` accepts only `0.3.0-rc.5` and `0.4.0-rc.1`; check the target against the [registry](../../scripts/local-bundles.json) before staging.

After reopening, verify the linked version, active Host row, General settings row and saved `enterMode`. Check the mode table below with an isolated draft; avoid submitting a real message or changing the user's preferences. Do not reinstall or replace the directory by hand. To remove the bundle, uninstall `dsh-composer-enter-bindings` by name with permission, leaving the source directory intact.

## Modes

| Mode | Enter | Ctrl/Cmd + Enter | Shift + Enter |
| --- | --- | --- | --- |
| **Send** (default) | Send | Send through the other delivery mode when available | Insert a line |
| **New line** | Insert a line | Send | Send through the other delivery mode when available |

The “other delivery mode” is the complement of the current **Send behavior while busy** preference while a turn is running:

- Send behavior while busy is **Queue** → the other delivery is **Steer**.
- Send behavior while busy is **Steer** → the other delivery is **Queue**.

When no turn is running, both gestures use the ordinary Queue submission, matching the built-in composer behavior.

## Configure

Open **Settings → General → Composer Enter shortcuts** and choose either **Send** or **New line**. In DSH `0.4.0-rc.1`, this row stays in the default preferences group; **Send behavior while busy** is in the separate interaction group. The preference is stored as this bundle's `enterMode` configuration and survives restarts. It can also be changed on the bundle's page in **Plugins**.

## Behavior details

- The default mode leaves the built-in composer keymap untouched.
- In **New line** mode, the plugin swaps the physical key combinations before Lexical and the composer keymap see them. Menus, IME composition, upload guards, empty-draft Steer, and the send-button delivery policy keep using the built-in logic.
- While the slash/reference trigger menu is open, any Enter chord settles the highlighted item; press Escape to close the menu before using Enter to insert a line.
- Alt+Enter, AltGraph, and combinations that mix Ctrl/Cmd with Shift are left alone.
- The shortcut reference still lists the built-in default labels; the setting row is the authoritative description of the active mapping.
