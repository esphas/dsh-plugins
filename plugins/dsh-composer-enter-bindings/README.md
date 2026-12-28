# Composer Enter bindings

A small DeepSeek Harness plugin that makes the conversation composer's Enter behavior configurable.

## Local development

Link the absolute path of `.local-releases/dsh-composer-enter-bindings/` once, not the source tree. Develop in `plugins/dsh-composer-enter-bindings/`. No compilation is needed. For a release, increment the version and run `pnpm pack`. Only run a relevant source test during development if the queue check will not cover it.

**High compatibility confidence**: public settings slots and keyboard events, no replacement services. `engines.dsh` keeps `0.3.0-rc.5` and anticipates the 0.4.x line from `0.4.0-rc.1`. For a new target, check the affected slot or gesture directly; no repack if already admitted and working. Extend the range and bump the package only when needed.

Use the [repository update queue](../../README.md#4-windows-desktop-按需重启更新) with `.local-releases/dsh-composer-enter-bindings.next`. The shared validator imports the Host entry and checks Config when affected. Local keyboard or compatibility changes run the packaged [smoke test](scripts/smoke-linked.mjs) once. For upstream sync, do not repeat developer tests; mark text-only edits as `metadata` even inside `client.js`.

After reopening, verify the linked version and active Host row. Check only the changed setting, saved `enterMode` or gesture, using an isolated draft without submitting a message or changing preferences. Do not reinstall or replace the directory by hand. To remove the bundle, uninstall `dsh-composer-enter-bindings` by name with permission, leaving the source directory intact.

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
