'use strict';

const { Clutter, GdkPixbuf, Gio, GLib, GObject } = imports.gi;
const Signals = imports.signals;

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'liquid-island-shell']);
const CONFIG_FILE = GLib.build_filenamev([CONFIG_DIR, 'theme.json']);
var DECORATIONS_DIR = GLib.build_filenamev([CONFIG_DIR, 'decorations']);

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
    blur: 0,
    gradient: true,
    bounce: true,
    bounceMode: 'back',
    animDuration: 320,
    color1: { h: 215, s: 15, l: 90 },
    color2: { h: 222, s: 26, l: 14 },
    fontColor: { h: 210, s: 40, l: 98 },
    decorations: [],
};

function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
}

var ASPECT_RATIOS = ['1:1', '4:3', '16:9', '9:16'];
var DECOR_POSITIONS = ['left', 'right', 'bottom'];

function getDecorationDimensions(ratio, size) {
    const s = clamp(Math.round(Number(size ?? 110)), 48, 500);
    if (ratio === '4:3')
        return [s, Math.round(s * 3 / 4)];
    if (ratio === '16:9')
        return [s, Math.round(s * 9 / 16)];
    if (ratio === '9:16')
        return [Math.round(s * 9 / 16), s];
    return [s, s];
}

function cloneDecoration(d, idx = 0) {
    const ratio = ASPECT_RATIOS.includes(d?.ratio) ? d.ratio : '1:1';
    const position = DECOR_POSITIONS.includes(d?.position) ? d.position : 'left';
    return {
        id: String(d?.id || `dec_${Date.now()}_${idx}`),
        sourcePath: String(d?.sourcePath || ''),
        cachePath: String(d?.cachePath || ''),
        ratio,
        position,
        zoom: clamp(Number(d?.zoom ?? 1.0), 1.0, 3.0),
        panX: clamp(Number(d?.panX ?? 0.0), -1.0, 1.0),
        panY: clamp(Number(d?.panY ?? 0.0), -1.0, 1.0),
        size: clamp(Math.round(Number(d?.size ?? 110)), 48, 500),
        radius: clamp(Math.round(Number(d?.radius ?? 18)), 0, 90),
        opacity: clamp(Number(d?.opacity ?? 1.0), 0.20, 1.0),
        offsetX: clamp(Math.round(Number(d?.offsetX ?? (d?.position === 'bottom' ? d?.offset : 0) ?? 0)), -240, 240),
        offsetY: clamp(Math.round(Number(d?.offsetY ?? (d?.position !== 'bottom' ? d?.offset : 0) ?? 0)), -240, 240),
    };
}

function renderDecorationCrop(dec, loadedPixbuf = null) {
    if (!dec || !dec.sourcePath || !GLib.file_test(dec.sourcePath, GLib.FileTest.IS_REGULAR))
        return dec?.cachePath || '';
    try {
        GLib.mkdir_with_parents(DECORATIONS_DIR, 0o755);
        let pix = loadedPixbuf;
        if (!pix) {
            pix = GdkPixbuf.Pixbuf.new_from_file(dec.sourcePath);
            pix = pix.apply_embedded_orientation() || pix;
        }
        const origW = pix.get_width();
        const origH = pix.get_height();
        if (origW <= 0 || origH <= 0)
            return dec.cachePath || '';

        const [dw, dh] = getDecorationDimensions(dec.ratio, dec.size);
        const ratio = dw / dh;

        let baseW, baseH;
        if (origW / origH > ratio) {
            baseH = origH;
            baseW = origH * ratio;
        } else {
            baseW = origW;
            baseH = origW / ratio;
        }

        const cropW = clamp(Math.round(baseW / dec.zoom), 2, origW);
        const cropH = clamp(Math.round(baseH / dec.zoom), 2, origH);
        const slackX = Math.max(0, origW - cropW);
        const slackY = Math.max(0, origH - cropH);
        const sx = clamp(Math.round(slackX * (0.5 - dec.panX * 0.5)), 0, origW - cropW);
        const sy = clamp(Math.round(slackY * (0.5 - dec.panY * 0.5)), 0, origH - cropH);

        const sub = pix.new_subpixbuf(sx, sy, cropW, cropH);
        const outW = Math.min(1000, dw * 2);
        const outH = Math.min(1000, dh * 2);
        const scaled = sub.scale_simple(outW, outH, GdkPixbuf.InterpType.BILINEAR);

        const nextName = `decor_${dec.id}_${GLib.get_monotonic_time()}.png`;
        const nextPath = GLib.build_filenamev([DECORATIONS_DIR, nextName]);
        scaled.savev(nextPath, 'png', [], []);

        if (dec.cachePath && dec.cachePath !== nextPath && GLib.file_test(dec.cachePath, GLib.FileTest.IS_REGULAR)) {
            try { Gio.File.new_for_path(dec.cachePath).delete(null); } catch (_e) {}
        }
        return nextPath;
    } catch (e) {
        log(`[LiquidIsland] Failed to crop decoration: ${e.message}`);
        return dec.cachePath || '';
    }
}

function cloneTheme(t) {
    const bounceMode = t.bounceMode === 'bounce' ? 'bounce' : 'back';
    return {
        transparency: clamp(Number(t.transparency ?? DEFAULT_THEME.transparency), 0.10, 0.95),
        blur: clamp(Math.round(Number(t.blur ?? DEFAULT_THEME.blur)), 0, 60),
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
        fontColor: {
            h: clamp(Math.round(Number(t.fontColor?.h ?? DEFAULT_THEME.fontColor.h)), 0, 360),
            s: clamp(Math.round(Number(t.fontColor?.s ?? DEFAULT_THEME.fontColor.s)), 0, 100),
            l: clamp(Math.round(Number(t.fontColor?.l ?? DEFAULT_THEME.fontColor.l)), 0, 100),
        },
        decorations: Array.isArray(t.decorations)
            ? t.decorations.map((d, i) => cloneDecoration(d, i))
            : [],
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

function hexToHsl(hexStr) {
    if (typeof hexStr !== 'string')
        return null;
    let clean = hexStr.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(clean))
        clean = clean.split('').map(c => c + c).join('');
    if (!/^[0-9a-fA-F]{6}$/.test(clean))
        return null;

    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    const l = (max + min) / 2;

    let h = 0;
    let s = 0;
    if (d !== 0) {
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        if (max === r) h = ((g - b) / d) + (g < b ? 6 : 0);
        else if (max === g) h = ((b - r) / d) + 2;
        else h = ((r - g) / d) + 4;
        h *= 60;
    }

    return {
        h: Math.round(h) % 360,
        s: Math.round(s * 100),
        l: Math.round(l * 100),
    };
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
            fontColor: partial.fontColor ? { ...this._theme.fontColor, ...partial.fontColor } : this._theme.fontColor,
            decorations: Array.isArray(partial.decorations) ? partial.decorations : this._theme.decorations,
        });
        this.emit('changed');
        this._scheduleSave();
    }

    reset() {
        const preservedDecorations = this._theme.decorations || [];
        this._theme = cloneTheme({ ...DEFAULT_THEME, decorations: preservedDecorations });
        this.emit('changed');
        this._scheduleSave();
    }

    _getSlotHsl(slot) {
        if (slot === 'color2')
            return this._theme.color2;
        if (slot === 'fontColor')
            return this._theme.fontColor;
        return this._theme.color1;
    }

    getColorHex(slot) {
        return hslToHex(this._getSlotHsl(slot));
    }

    getColorCss(slot, alpha = 1.0) {
        return rgbaStr(this._getSlotHsl(slot), alpha);
    }

    getIslandStyle(expanded, hovered) {
        const t = this._theme;
        const baseAlpha = t.transparency;
        const boost = expanded ? 0.08 : (hovered ? 0.05 : 0.0);
        const mainAlpha = clamp(baseAlpha + boost, 0.10, 0.96);
        const fontCss = `color: ${hslToHex(t.fontColor)};`;

        if (!t.gradient) {
            return `background-color: ${rgbaStr(t.color1, mainAlpha)}; ${fontCss}`;
        }

        const startAlpha = clamp(mainAlpha * 0.55, 0.08, 0.92);
        const endAlpha = mainAlpha;
        return `background-gradient-direction: vertical; ` +
               `background-gradient-start: ${rgbaStr(t.color1, startAlpha)}; ` +
               `background-gradient-end: ${rgbaStr(t.color2, endAlpha)}; ${fontCss}`;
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
        const baseExtras = `color: ${hslToHex(t.fontColor)}; border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.22); box-shadow: none;`;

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

const ROUNDED_CLIP_GLSL = `
uniform sampler2D tex;
uniform float width;
uniform float height;
uniform float radius;

void main() {
    vec2 uv = cogl_tex_coord_in[0].st;
    vec4 c = texture2D(tex, uv);
    vec2 pos = uv * vec2(width, height);
    vec2 halfSize = vec2(width, height) * 0.5;
    float r = min(radius, min(halfSize.x, halfSize.y));
    vec2 d = abs(pos - halfSize) - (halfSize - vec2(r));
    float dist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
    float alpha = 1.0 - smoothstep(-1.0, 0.5, dist);
    cogl_color_out = c * alpha;
}
`;

/**
 * Clips an actor's offscreen texture (e.g. Shell.BlurEffect) to a smooth rounded rectangle.
 */
var RoundedClipEffect = GObject.registerClass({
    GTypeName: 'LiquidIslandRoundedClipEffect',
}, class RoundedClipEffect extends Clutter.ShaderEffect {
    _init() {
        super._init({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
        this.set_shader_source(ROUNDED_CLIP_GLSL);
        this._w = 100;
        this._h = 34;
        this._r = 20;
    }

    setBounds(width, height, radius) {
        const w = Math.max(1, width);
        const h = Math.max(1, height);
        const r = Math.max(0, radius);
        if (this._w !== w) {
            this._w = w;
            this.set_uniform_value('width', parseFloat(w - 1e-6));
        }
        if (this._h !== h) {
            this._h = h;
            this.set_uniform_value('height', parseFloat(h - 1e-6));
        }
        if (this._r !== r) {
            this._r = r;
            this.set_uniform_value('radius', parseFloat(r - 1e-6));
        }
    }
});
