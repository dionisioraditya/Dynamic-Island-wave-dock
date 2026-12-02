'use strict';

const { Meta } = imports.gi;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const { ThemeManager } = Me.imports.theme;
const { SystemServices } = Me.imports.services;
const { DynamicIsland } = Me.imports.island;
const { LiquidGlassDock } = Me.imports.dock;

class LiquidIslandExtension {
    constructor() {
        this._themeManager = null;
        this._services = null;
        this._island = null;
        this._dock = null;
        this._unredirectDisabled = false;
        this._minSignalId = 0;
        this._unminSignalId = 0;
    }

    enable() {
        if (!this._unredirectDisabled) {
            Meta.disable_unredirect_for_display(global.display);
            this._unredirectDisabled = true;
        }
        this._themeManager = new ThemeManager();
        this._services = new SystemServices();
        this._island = new DynamicIsland(this._services, this._themeManager);
        this._dock = new LiquidGlassDock(this._themeManager);

        this._minSignalId = global.window_manager.connect('minimize', (_wm, actor) => {
            if (actor && actor.meta_window && actor.meta_window.is_monitor_sized()) {
                const trans = actor.get_transition('opacity');
                if (trans)
                    trans.set_duration(120);
            }
        });
        this._unminSignalId = global.window_manager.connect('unminimize', (_wm, actor) => {
            if (actor && actor.meta_window && actor.meta_window.is_monitor_sized()) {
                const trans = actor.get_transition('opacity');
                if (trans)
                    trans.set_duration(150);
            }
        });
    }

    disable() {
        if (this._minSignalId) {
            global.window_manager.disconnect(this._minSignalId);
            this._minSignalId = 0;
        }
        if (this._unminSignalId) {
            global.window_manager.disconnect(this._unminSignalId);
            this._unminSignalId = 0;
        }
        if (this._dock) {
            this._dock.destroy();
            this._dock = null;
        }
        if (this._island) {
            this._island.destroy();
            this._island = null;
        }
        if (this._services) {
            this._services.destroy();
            this._services = null;
        }
        if (this._themeManager) {
            this._themeManager.destroy();
            this._themeManager = null;
        }
        if (this._unredirectDisabled) {
            Meta.enable_unredirect_for_display(global.display);
            this._unredirectDisabled = false;
        }
    }
}

function init() {
    return new LiquidIslandExtension();
}
