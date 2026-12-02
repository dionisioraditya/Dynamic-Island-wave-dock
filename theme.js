'use strict';

const { Gio, GLib } = imports.gi;
const Signals = imports.signals;

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'liquid-island-shell']);
const CONFIG_FILE = GLib.build_filenamev([CONFIG_DIR, 'theme.json']);

var THEME_PRESETS = [
    { name: 'Frosted', h: 215, s: 15, l: 90 },
    { name: 'Smoky',   h: 222, s: 26, l: 14 },
    { name: 'Ocean',   h: 214, s: 78, l: 52 },
    { name: 'Mint',    h: 158, s: 64, l: 44 },
    { name: 'Violet',  h: 268, s: 68, l: 56 },
    { name: 'Rose',    h: 342, s: 76, l: 58 },
    { name: 'Amber',   h: 36,  s: 86, l: 54 },
];

var DEFAULT_THEME = {
    transparency: 0.44,
    gradient: true,
    bounce: true,
    bounceMode: 'back',
    animDuration: 320,
    color1: { h: 215, s: 15, l: 90 },
    color2: { h: 222, s: 26, l: 14 },
};

function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
}

function cloneTheme(t) {
    const bounceMode = t.bounceMode === 'bounce' ? 'bounce' : 'back';
    return {
        transparency: clamp(Number(t.transparency ?? DEFAULT_THEME.transparency), 0.10, 0.95),
        gradient: Boolean(t.gradient ?? DEFAULT_THEME.gradient),
        bounce: Boolean(t.bounce ?? DEFAULT_THEME.bounce),
        bounceMode,
        animDuration: clamp(Math.round(Number(t.animDuration ?? DEFAULT_THEME.animDuration)), 150, 550),
        color1: {
            h: clamp(Math.round(Number(t.color1?.h ?? DEFAULT_THEME.color1.h)), 0, 360),
            s: clamp(Math.round(Number(t.color1?.s ?? DEFAULT_THEME.color1.s)), 0, 100),
            l: clamp(Math.round(Number(t.color1?.l ?? DEFAULT_THEME.color1.l)), 0, 100),
        },
        color2: {
            h: clamp(Math.round(Number(t.color2?.h ?? DEFAULT_THEME.color2.h)), 0, 360),
            s: clamp(Math.round(Number(t.color2?.s ?? DEFAULT_THEME.color2.s)), 0, 100),
            l: clamp(Math.round(Number(t.color2?.l ?? DEFAULT_THEME.color2.l)), 0, 100),
        },
    };
}

function hslToRgb(h, s, l) {
    const hh = ((h % 360) + 360) % 360;
    const ss = clamp(s, 0, 100) / 100;
    const ll = clamp(l, 0, 100) / 100;

    const c = (1 - Math.abs(2 * ll - 1)) * ss;
    const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
    const m = ll - c / 2;

    let r1 = 0, g1 = 0, b1 = 0;
    if (hh < 60) { r1 = c; g1 = x; b1 = 0; }
    else if (hh < 120) { r1 = x; g1 = c; b1 = 0; }
    else if (hh < 180) { r1 = 0; g1 = c; b1 = x; }
    else if (hh < 240) { r1 = 0; g1 = x; b1 = c; }
    else if (hh < 300) { r1 = x; g1 = 0; b1 = c; }
    else { r1 = c; g1 = 0; b1 = x; }

    return {
        r: Math.round((r1 + m) * 255),
        g: Math.round((g1 + m) * 255),
        b: Math.round((b1 + m) * 255),
    };
}

function hslToHex(hsl) {
    const { r, g, b } = hslToRgb(hsl.h, hsl.s, hsl.l);
    const hex = (n) => n.toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`.toUpperCase();
}

function rgbaStr(hsl, alpha) {
    const { r, g, b } = hslToRgb(hsl.h, hsl.s, hsl.l);
    return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1).toFixed(3)})`;
}

/**
 * Stores, persists, and generates St CSS background styles for both
 * the Dynamic Island and the Liquid Glass Dock.
 */
var ThemeManager = class ThemeManager {
    constructor() {
        this._theme = cloneTheme(DEFAULT_THEME);
        this._saveTimerId = 0;
        this._load();
    }

    _load() {
        try {
            const file = Gio.File.new_for_path(CONFIG_FILE);
            if (!file.query_exists(null))
                return;
            const [ok, bytes] = file.load_contents(null);
            if (ok) {
                const parsed = JSON.parse(imports.byteArray.toString(bytes));
                this._theme = cloneTheme(parsed);
            }
        } catch (e) {
            log(`[LiquidIsland] Failed to load theme.json: ${e.message}`);
        }
    }

    _scheduleSave() {
        if (this._saveTimerId) {
            GLib.source_remove(this._saveTimerId);
            this._saveTimerId = 0;
        }
        this._saveTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            this._saveTimerId = 0;
            this._saveNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _saveNow() {
        try {
            GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
            const file = Gio.File.new_for_path(CONFIG_FILE);
            const payload = JSON.stringify(this._theme, null, 2);
            file.replace_contents(
                payload,
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        } catch (e) {
            log(`[LiquidIsland] Failed to save theme.json: ${e.message}`);
        }
    }

    getTheme() {
        return cloneTheme(this._theme);
    }

    updateTheme(partial) {
        this._theme = cloneTheme({
            ...this._theme,
            ...partial,
            color1: partial.color1 ? { ...this._theme.color1, ...partial.color1 } : this._theme.color1,
            color2: partial.color2 ? { ...this._theme.color2, ...partial.color2 } : this._theme.color2,
        });
        this.emit('changed');
        this._scheduleSave();
    }

    reset() {
        this._theme = cloneTheme(DEFAULT_THEME);
        this.emit('changed');
        this._scheduleSave();
    }

    getColorHex(slot) {
        const hsl = slot === 'color2' ? this._theme.color2 : this._theme.color1;
        return hslToHex(hsl);
    }

    getColorCss(slot, alpha = 1.0) {
        const hsl = slot === 'color2' ? this._theme.color2 : this._theme.color1;
        return rgbaStr(hsl, alpha);
    }

    getIslandStyle(expanded, hovered) {
        const t = this._theme;
        const baseAlpha = t.transparency;
        const boost = expanded ? 0.08 : (hovered ? 0.05 : 0.0);
        const mainAlpha = clamp(baseAlpha + boost, 0.10, 0.96);

        if (!t.gradient) {
            return `background-color: ${rgbaStr(t.color1, mainAlpha)};`;
        }

        const startAlpha = clamp(mainAlpha * 0.55, 0.08, 0.92);
        const endAlpha = mainAlpha;
        return `background-gradient-direction: vertical; ` +
               `background-gradient-start: ${rgbaStr(t.color1, startAlpha)}; ` +
               `background-gradient-end: ${rgbaStr(t.color2, endAlpha)};`;
    }

    getDockStyle(hovered) {
        const t = this._theme;
        const baseAlpha = t.transparency;
        const mainAlpha = clamp(baseAlpha + (hovered ? 0.08 : 0.0), 0.10, 0.96);

        if (!t.gradient) {
            return `background-color: ${rgbaStr(t.color1, mainAlpha)} !important;`;
        }

        const startAlpha = clamp(mainAlpha * 0.55, 0.08, 0.92);
        const endAlpha = mainAlpha;
        return `background-gradient-direction: vertical !important; ` +
               `background-gradient-start: ${rgbaStr(t.color1, startAlpha)} !important; ` +
               `background-gradient-end: ${rgbaStr(t.color2, endAlpha)} !important;`;
    }

    getDockCairoColors(hovered) {
        const t = this._theme;
        const baseAlpha = t.transparency;
        const mainAlpha = clamp(baseAlpha + (hovered ? 0.08 : 0.0), 0.10, 0.96);
        const c1 = hslToRgb(t.color1.h, t.color1.s, t.color1.l);
        const c2 = hslToRgb(t.color2.h, t.color2.s, t.color2.l);

        if (!t.gradient) {
            return {
                gradient: false,
                start: [c1.r / 255, c1.g / 255, c1.b / 255, mainAlpha],
                end: [c1.r / 255, c1.g / 255, c1.b / 255, mainAlpha],
            };
        }

        const startAlpha = clamp(mainAlpha * 0.55, 0.08, 0.92);
        return {
            gradient: true,
            start: [c1.r / 255, c1.g / 255, c1.b / 255, startAlpha],
            end: [c2.r / 255, c2.g / 255, c2.b / 255, mainAlpha],
        };
    }

    getTooltipStyle() {
        const t = this._theme;
        const mainAlpha = clamp(t.transparency, 0.10, 0.96);
        const baseExtras = 'border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.22); box-shadow: none;';

        if (!t.gradient) {
            return `background-color: ${rgbaStr(t.color1, mainAlpha)}; ${baseExtras}`;
        }

        const startAlpha = clamp(mainAlpha * 0.55, 0.08, 0.92);
        return `background-gradient-direction: vertical; ` +
               `background-gradient-start: ${rgbaStr(t.color1, startAlpha)}; ` +
               `background-gradient-end: ${rgbaStr(t.color2, mainAlpha)}; ${baseExtras}`;
    }

    destroy() {
        if (this._saveTimerId) {
            GLib.source_remove(this._saveTimerId);
            this._saveTimerId = 0;
            this._saveNow();
        }
    }
};

Signals.addSignalMethods(ThemeManager.prototype);
