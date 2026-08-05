'use strict';

const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');

/*
 * Obsidian runs one renderer per vault, so opening a vault always creates a new
 * OS window. Only the built-in "Change vault" command closes the old one; the
 * vault switcher, "Open another vault", obsidian:// links and desktop shortcuts
 * all leave it behind, and windows accumulate.
 *
 * When a vault finishes loading, this plugin closes any window belonging to a
 * different vault.
 *
 * Identifying which vault a window belongs to is the whole problem. Window
 * titles contain the vault name, but their format is not part of any public API
 * and varies by platform, and a misread means closing the wrong window. Instead
 * each instance publishes its own window ids and vault identity to localStorage,
 * which Obsidian shares across vault windows (they share the app://obsidian.md
 * origin). Every window reports its own identity rather than having it guessed,
 * which behaves the same on every platform.
 */

const REGISTRY_KEY = 'single-vault-window:registry';

const DEFAULT_SETTINGS = {
    closeOnStartup: true,
    delayMs: 500,
};

const MIN_DELAY_MS = 0;
const MAX_DELAY_MS = 10000;

/*
 * A pop-out is not on workspace.floatingSplit yet when window-open fires, so
 * re-registering has to wait a moment for the window to be attached.
 */
const REGISTER_DEBOUNCE_MS = 250;

/*
 * Reaching other windows from a renderer needs @electron/remote. Obsidian
 * exposes it both as its own module and as electron.remote depending on the
 * build, so try both and treat absence as normal rather than throwing.
 */
function getRemote() {
    const candidates = [
        () => require('@electron/remote'),
        () => require('electron').remote,
    ];

    for (const load of candidates) {
        try {
            const remote = load();
            if (remote && remote.BrowserWindow && typeof remote.getCurrentWindow === 'function') {
                return remote;
            }
        } catch (e) {
            // Try the next one.
        }
    }
    return null;
}

/*
 * Electron numbers windows from 1 on every app start, so ids from a previous run
 * would collide with current ones. Tagging entries with the main process id
 * makes stale ones identifiable. Returns null when unavailable: without it,
 * stale entries cannot be told apart from live ones, and acting on that
 * ambiguity risks closing the wrong window, so callers must stand down instead.
 */
function sessionId(remote) {
    const pid = remote.process && remote.process.pid;
    return typeof pid === 'number' && pid > 0 ? pid : null;
}

/*
 * appId is stable and unique per vault. Vault names are not: two vaults in
 * different directories can share a folder name, and comparing on name alone
 * would treat them as one vault. The name is carried only for messages.
 */
function vaultIdentity(app) {
    return {
        id: typeof app.appId === 'string' && app.appId ? app.appId : `name:${app.vault.getName()}`,
        name: app.vault.getName(),
    };
}

/*
 * A vault can own more than one window: its main window plus any pop-outs. All
 * of them must be registered, otherwise a pop-out belonging to the vault you
 * switched away from would be left orphaned on screen.
 *
 * Pop-out windows report no parent window, so they cannot be traced back to
 * their vault through Electron alone. Obsidian tracks them on
 * workspace.floatingSplit, which is not a documented API - hence the defensive
 * guards. If it ever changes shape, this degrades to registering the main window
 * only, which leaves pop-outs alone rather than misbehaving.
 */
function ownWindowIds(app, remote) {
    const ids = [];

    try {
        ids.push(remote.getCurrentWindow().id);
    } catch (e) {
        return ids;
    }

    try {
        const floating = app.workspace.floatingSplit;
        const children = floating && floating.children;
        if (Array.isArray(children)) {
            for (const child of children) {
                try {
                    const popout = child.win.require('@electron/remote');
                    const id = popout.getCurrentWindow().id;
                    if (typeof id === 'number' && !ids.includes(id)) ids.push(id);
                } catch (e) {
                    // This pop-out can't be identified; skip it.
                }
            }
        }
    } catch (e) {
        // No pop-out information available.
    }

    return ids;
}

class SingleVaultWindowPlugin extends Plugin {
    async onload() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
        this.startupTimer = null;
        this.registerTimer = null;

        this.addSettingTab(new SingleVaultWindowSettingTab(this.app, this));

        this.addCommand({
            id: 'close-other-vault-windows',
            name: 'Close other vault windows now',
            callback: () => this.closeOtherVaultWindows({ manual: true }),
        });

        // Register immediately so a window opening right now can see this vault,
        // even when this instance is not the one doing the closing.
        this.register(() => this.unregisterWindows());
        this.registerWindows();

        // Pop-outs open and close throughout a session, so keep the set current.
        this.registerEvent(this.app.workspace.on('window-open', () => this.scheduleRegister()));
        this.registerEvent(this.app.workspace.on('window-close', () => this.scheduleRegister()));

        if (this.settings.closeOnStartup) {
            this.app.workspace.onLayoutReady(() => {
                this.startupTimer = window.setTimeout(
                    () => this.closeOtherVaultWindows({ manual: false }),
                    this.settings.delayMs
                );
            });
        }
    }

    onunload() {
        if (this.startupTimer !== null) {
            window.clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.registerTimer !== null) {
            window.clearTimeout(this.registerTimer);
            this.registerTimer = null;
        }
    }

    scheduleRegister() {
        if (this.registerTimer !== null) window.clearTimeout(this.registerTimer);
        this.registerTimer = window.setTimeout(() => {
            this.registerTimer = null;
            this.registerWindows();
        }, REGISTER_DEBOUNCE_MS);
    }

    readRegistry() {
        try {
            const parsed = JSON.parse(localStorage.getItem(REGISTRY_KEY));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch (e) {
            // Corrupt or absent. Start clean.
        }
        return {};
    }

    writeRegistry(registry) {
        try {
            localStorage.setItem(REGISTRY_KEY, JSON.stringify(registry));
        } catch (e) {
            // Storage full or unavailable; the plugin simply does nothing.
        }
    }

    /* Drop entries from previous app runs and windows that no longer exist. */
    pruneRegistry(registry, remote, session) {
        const live = new Set(remote.BrowserWindow.getAllWindows().map((w) => w.id));

        for (const key of Object.keys(registry)) {
            const entry = registry[key];
            const isValid =
                entry &&
                typeof entry.id === 'string' &&
                typeof entry.main === 'number' &&
                entry.session === session &&
                live.has(Number(key));

            if (!isValid) delete registry[key];
        }
        return registry;
    }

    /*
     * Every window in the app shares one localStorage key, so read-mutate-write
     * from a stale snapshot would drop entries another vault wrote in the
     * meantime - and a dropped entry reads as "unknown vault", which is exactly
     * what stops a window being closed. Always re-read immediately before
     * writing and apply only this vault's own changes.
     */
    commitRegistry(remote, session, apply) {
        const registry = this.pruneRegistry(this.readRegistry(), remote, session);
        apply(registry);
        this.writeRegistry(registry);
        return registry;
    }

    registerWindows() {
        const remote = getRemote();
        if (!remote) return;

        const session = sessionId(remote);
        if (session === null) return;

        try {
            const vault = vaultIdentity(this.app);
            const mainId = remote.getCurrentWindow().id;
            const ids = ownWindowIds(this.app, remote);

            this.commitRegistry(remote, session, (registry) => {
                for (const id of ids) {
                    registry[String(id)] = {
                        id: vault.id,
                        name: vault.name,
                        session,
                        main: mainId,
                    };
                }
            });
        } catch (e) {
            // A window can be torn down mid-call; nothing here is worth surfacing.
        }
    }

    unregisterWindows() {
        const remote = getRemote();
        if (!remote) return;

        const session = sessionId(remote);
        if (session === null) return;

        try {
            const ids = ownWindowIds(this.app, remote);
            this.commitRegistry(remote, session, (registry) => {
                for (const id of ids) delete registry[String(id)];
            });
        } catch (e) {
            // Same.
        }
    }

    closeOtherVaultWindows({ manual }) {
        const remote = getRemote();
        if (!remote) {
            if (manual) new Notice('Electron window access is unavailable.');
            return;
        }

        const session = sessionId(remote);
        if (session === null) {
            if (manual) new Notice('Cannot identify this Obsidian session; nothing was closed.');
            return;
        }

        try {
            const current = remote.getCurrentWindow();
            const vault = vaultIdentity(this.app);
            const mine = new Set(ownWindowIds(this.app, remote));

            // Claim this vault's windows before closing anything, so an instance
            // loading concurrently sees them as taken.
            let registry = this.commitRegistry(remote, session, (reg) => {
                for (const id of mine) {
                    reg[String(id)] = {
                        id: vault.id,
                        name: vault.name,
                        session,
                        main: current.id,
                    };
                }
            });

            const doomed = [];
            let unidentified = 0;

            for (const win of remote.BrowserWindow.getAllWindows()) {
                if (mine.has(win.id) || win.id === current.id) continue;

                let destroyed = false;
                try {
                    destroyed = win.isDestroyed();
                } catch (e) {
                    continue;
                }
                if (destroyed) continue;

                const entry = registry[String(win.id)];

                // No entry means that window never announced itself: the plugin
                // is not enabled in it, or it is still starting up, or it is not
                // a vault window at all. Leave it alone rather than guess.
                if (!entry) {
                    unidentified++;
                    continue;
                }

                // Another window of this same vault.
                if (entry.id === vault.id) continue;

                /*
                 * Only ever close windows older than this one.
                 *
                 * Without this, two vaults starting together each close the
                 * other and the user is left with nothing, and enabling the
                 * plugin in a long-open window would close the newer vault the
                 * user is actually working in. Electron window ids increase
                 * within a session, so "older" is simply a lower id, and the
                 * newest window always survives.
                 *
                 * The manual command is an explicit instruction, so it is
                 * exempt - the user asked for the other windows to go.
                 */
                if (!manual && entry.main >= current.id) continue;

                doomed.push({ win, key: String(win.id) });
            }

            for (const target of doomed) {
                try {
                    target.win.close();
                } catch (e) {
                    // Window disappeared between enumeration and close.
                }
            }

            if (doomed.length > 0) {
                this.commitRegistry(remote, session, (reg) => {
                    for (const target of doomed) delete reg[target.key];
                });
            }

            if (manual) this.reportOutcome(doomed.length, unidentified);
        } catch (e) {
            if (manual) new Notice('Could not close other vault windows.');
        }
    }

    reportOutcome(closed, unidentified) {
        let message =
            closed > 0
                ? `Closed ${closed} window${closed > 1 ? 's' : ''} from other vaults.`
                : 'No other vault windows to close.';

        if (unidentified > 0) {
            const plural = unidentified > 1;
            message +=
                ` ${unidentified} window${plural ? 's' : ''} could not be identified and ${plural ? 'were' : 'was'} left open` +
                ' (the plugin may not be enabled there, or it may still be starting up).';
        }

        new Notice(message);
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}

class SingleVaultWindowSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();

        new Setting(containerEl)
            .setName('Close other vaults on startup')
            .setDesc(
                'When this vault opens, close any window belonging to a different vault.' +
                ' Other windows of this same vault, including pop-outs, are never closed.'
            )
            .addToggle((toggle) =>
                toggle.setValue(this.plugin.settings.closeOnStartup).onChange(async (value) => {
                    this.plugin.settings.closeOnStartup = value;
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl)
            .setName('Startup delay')
            .setDesc(
                `Milliseconds to wait after the workspace loads before closing other windows` +
                ` (${MIN_DELAY_MS}-${MAX_DELAY_MS}). Raise this if a window is occasionally missed.`
            )
            .addText((text) =>
                text
                    .setPlaceholder(String(DEFAULT_SETTINGS.delayMs))
                    .setValue(String(this.plugin.settings.delayMs))
                    .onChange(async (value) => {
                        const parsed = Number.parseInt(value, 10);
                        if (!Number.isInteger(parsed)) return;

                        // Clamp rather than silently discard, so the stored value
                        // always matches what the field shows.
                        const clamped = Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, parsed));
                        this.plugin.settings.delayMs = clamped;
                        await this.plugin.saveSettings();
                        if (clamped !== parsed) text.setValue(String(clamped));
                    })
            );
    }
}

module.exports = SingleVaultWindowPlugin;
