# Single Vault Window

An Obsidian plugin that closes windows belonging to *other* vaults when a vault opens, so switching vaults leaves you with one window instead of a growing pile.

## What it does, and what it does not

Obsidian runs one renderer per vault, so **opening a vault always creates a new OS window**. That is architectural and no plugin can change it.

What varies is whether the *old* window is cleaned up. The built-in **"Change vault"** command closes it. Every other route — the vault switcher, "Open another vault", `obsidian://` links, desktop shortcuts — leaves it open, and windows accumulate.

This plugin closes them, whichever route you used.

> **It does not give you same-window vault switching.** You will still see a new window appear during a switch. What you will not get is four Obsidian windows open by the end of the day. If a seamless in-place swap is what you're after, this plugin is not it, and [the feature request](https://forum.obsidian.md/t/a-setting-to-open-new-vault-in-the-same-app-window-desktop/87763) is the thing to follow.

## Behaviour

| Situation | Result |
| --- | --- |
| Open vault B while vault A is open | A's windows close, including its pop-outs |
| Pop-out windows of the current vault | Never closed |
| Multiple windows of the same vault | Never closed |
| A window where this plugin isn't enabled | Never closed — its vault can't be identified |
| Two vaults starting at the same time | Newest survives; they can't close each other |

Windows are closed with Electron's `BrowserWindow.close()`, the same path as clicking the X, so the other vault shuts down normally. Nothing is destroyed or force-killed.

A window is only closed when it has positively identified itself as belonging to a *different* vault, **and** is older than the window doing the closing. Anything unknown is left alone, so the failure mode is a window staying open rather than the wrong one closing.

That age rule is what makes it safe to have several vaults starting at once: the newest window always wins, so they can never close each other and leave you with nothing. The manual command is exempt, since asking for it is explicit.

## Installation

Not in the community plugin directory. Install manually or with [BRAT](https://github.com/TfTHacker/obsidian42-brat).

**Manual:** download `main.js` and `manifest.json` from the [latest release](https://github.com/ryan-little/obsidian-single-vault-window/releases/latest) into `<vault>/.obsidian/plugins/single-vault-window/`, then enable it under Settings → Community plugins.

Install it in **every vault you switch between**. A vault without the plugin can't announce which vault it is, so its windows are left alone by design.

## Settings

- **Close other vaults on startup** — on by default. Turn it off to keep the plugin available only as a manual command.
- **Startup delay** — milliseconds to wait after the workspace loads. Default 500.

There is also a command, **"Close other vault windows now"**, if you'd rather trigger it yourself.

## How it identifies vaults

The obvious approach is reading window titles, which contain the vault name. This plugin deliberately does not do that: the title format is not a public API, it varies by platform, and misreading one means closing the wrong window.

Instead each instance publishes its own window ids — its main window plus any pop-outs — to `localStorage`, which Obsidian shares across vault windows (they share the `app://obsidian.md` origin). Every window reports its own identity rather than having it guessed.

Vaults are compared by Obsidian's internal `appId`, not by name, so two vaults that happen to share a folder name in different directories are still told apart. Entries are tagged with the Electron main process id, since window ids restart from 1 on each app launch and would otherwise collide with the previous run's.

The registry is stored under the `single-vault-window:registry` key and holds window ids, vault ids and vault names for the current session. No file paths are stored. It is shared storage, so anything else running in your vault windows can read it; if that matters to you, this plugin isn't a good fit.

Desktop only — it uses Electron APIs that don't exist on mobile, where the problem doesn't exist either.

## Compatibility

Requires Obsidian 1.13.0+.

Reaching other windows from a renderer depends on `@electron/remote`, which Obsidian still ships but Electron has deprecated. If a future Obsidian release drops it, this plugin will stop working. It degrades quietly rather than erroring.

Developed and tested on Windows. The vault identification contains no platform-specific code and should work on macOS and Linux, but I have not tested there — reports welcome.

## Development status

**This is a personal plugin, published in case it's useful to someone else. It is not in active development.**

I use it daily, so if it breaks for me I will probably fix it and push an update. Beyond that, expect no roadmap, no feature work, and no reliable response to issues or pull requests. Please fork it if you want it to go somewhere.

## License

[MIT](LICENSE)
