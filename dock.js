'use strict';

const { GLib, St } = imports.gi;
const Cairo = imports.cairo;
const Main = imports.ui.main;

const BUMP_PAD = 14;
const BUMP_HEIGHT = 11.5;
const BUMP_SIGMA = 30.0;
const FRAME_MS = 16;
const LABEL_LIFT_Y = 14;
const DROP_TAIL_H = 8;

/**
 * Renders a Liquid Glass dock background via St.DrawingArea + Cairo
 * with a smooth Gaussian curve on the top edge that follows the hovered X coordinate.
 */
var LiquidGlassDock = class LiquidGlassDock {
    constructor(themeManager) {
        this._themeManager = themeManager;
        this._hooks = new Map();
        this._labels = new Map();
        this._uiGroupSignalId = 0;
        this._themeSignalId = 0;

        if (this._themeManager) {
            this._themeSignalId = this._themeManager.connect('changed', () => {
                this._repaintAll();
                this._applyLabelThemeAll();
            });
        }

        this._uiGroupSignalId = Main.uiGroup.connect('actor-added', (_group, actor) => {
            if (this._isDashContainer(actor))
                this._hookDock(actor);
            else if (this._isDashLabel(actor))
                this._hookLabel(actor);
        });

        Main.uiGroup.get_children().forEach(actor => {
            if (this._isDashContainer(actor))
                this._hookDock(actor);
            else if (this._isDashLabel(actor))
                this._hookLabel(actor);
        });
    }

    _isDashLabel(actor) {
        return actor &&
            typeof actor.has_style_class_name === 'function' &&
            actor.has_style_class_name('dash-label');
    }

    _hookLabel(label) {
        if (this._labels.has(label))
            return;

        const dropBg = new St.DrawingArea({
            name: 'liquidGlassDropTooltip',
            reactive: false,
            visible: Boolean(label.visible),
        });

        Main.uiGroup.add_child(dropBg);
        Main.uiGroup.set_child_below_sibling(dropBg, label);

        label.translation_y = -LABEL_LIFT_Y;
        label.set_style(
            'background: transparent !important; ' +
            'background-color: transparent !important; ' +
            'border: none !important; ' +
            'box-shadow: none !important; ' +
            'padding: 5px 12px;'
        );

        const syncDrop = () => {
            const w = Math.max(0, Math.round(label.width));
            const h = Math.max(0, Math.round(label.height));
            dropBg.visible = Boolean(label.visible) && w > 4 && h > 4;
            dropBg.set_position(Math.round(label.x), Math.round(label.y - LABEL_LIFT_Y));
            dropBg.set_size(w, h + DROP_TAIL_H);
            if (dropBg.visible)
                dropBg.queue_repaint();
        };

        dropBg.connect('repaint', (area) => this._drawDropTooltip(area));

        const sigIds = [
            label.connect('notify::visible', syncDrop),
            label.connect('notify::x', syncDrop),
            label.connect('notify::y', syncDrop),
            label.connect('notify::width', syncDrop),
            label.connect('notify::height', syncDrop),
        ];

        const destroyId = label.connect('destroy', () => {
            this._unhookLabel(label);
        });

        this._labels.set(label, { dropBg, sigIds, destroyId });
        syncDrop();
    }

    _drawDropTooltip(area) {
        const [cw, ch] = area.get_surface_size();
        if (cw <= 8 || ch <= DROP_TAIL_H + 8)
            return;

        const cr = area.get_context();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const leftX = 0.75;
        const rightX = cw - 0.75;
        const topY = 0.75;
        const bodyBotY = ch - DROP_TAIL_H;
        const tipY = ch - 0.75;
        const midX = cw / 2;
        const r = Math.min(13, (bodyBotY - topY) / 2 - 0.5);
        const tailHalf = Math.min(13, (rightX - leftX - 2 * r) * 0.45);

        cr.newPath();
        cr.arc(leftX + r, topY + r, r, Math.PI, 1.5 * Math.PI);
        cr.arc(rightX - r, topY + r, r, 1.5 * Math.PI, 0);
        cr.arc(rightX - r, bodyBotY - r, r, 0, 0.5 * Math.PI);

        // Smooth water-drop pointer curving downward to bottom-center
        if (tailHalf > 3) {
            cr.lineTo(midX + tailHalf, bodyBotY);
            cr.curveTo(
                midX + tailHalf * 0.42, bodyBotY,
                midX + 2.5, tipY,
                midX, tipY
            );
            cr.curveTo(
                midX - 2.5, tipY,
                midX - tailHalf * 0.42, bodyBotY,
                midX - tailHalf, bodyBotY
            );
        }

        cr.arc(leftX + r, bodyBotY - r, r, 0.5 * Math.PI, Math.PI);
        cr.closePath();

        const colors = this._themeManager
            ? this._themeManager.getDockCairoColors(false)
            : {
                gradient: true,
                start: [0.88, 0.90, 0.92, 0.30],
                end: [0.10, 0.12, 0.17, 0.50],
            };

        if (colors.gradient) {
            const pat = new Cairo.LinearGradient(0, topY, 0, tipY);
            pat.addColorStopRGBA(0, ...colors.start);
            pat.addColorStopRGBA(1, ...colors.end);
            cr.setSource(pat);
        } else {
            cr.setSourceRGBA(...colors.start);
        }
        cr.fillPreserve();

        const rim = new Cairo.LinearGradient(0, topY, 0, tipY);
        rim.addColorStopRGBA(0, 1, 1, 1, 0.50);
        rim.addColorStopRGBA(1, 1, 1, 1, 0.25);
        cr.setSource(rim);
        cr.setLineWidth(1.1);
        cr.stroke();

        cr.$dispose();
    }

    _unhookLabel(label) {
        const entry = this._labels.get(label);
        if (!entry)
            return;

        try {
            entry.sigIds.forEach(id => label.disconnect(id));
            label.disconnect(entry.destroyId);
        } catch (_e) {}

        try {
            label.translation_y = 0;
            label.set_style(null);
        } catch (_e) {}

        try {
            if (entry.dropBg)
                entry.dropBg.destroy();
        } catch (_e) {}

        this._labels.delete(label);
    }

    _applyLabelThemeAll() {
        for (const entry of this._labels.values()) {
            try {
                if (entry.dropBg && entry.dropBg.visible)
                    entry.dropBg.queue_repaint();
            } catch (_e) {}
        }
    }

    _isDashContainer(actor) {
        return actor &&
            actor.get_name() === 'dashtodockContainer' &&
            actor.dash &&
            actor.dash._background &&
            actor._box;
    }

    _repaintAll() {
        for (const info of this._hooks.values()) {
            if (info.canvas)
                info.canvas.queue_repaint();
        }
    }

    _ensureAnimTimer(info) {
        if (info.animTimerId)
            return;
        info.animTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_MS, () => {
            if (info.destroyed) {
                info.animTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }

            const hovered = Boolean(info.hoverBox.hover);
            const targetBump = hovered ? 1.0 : 0.0;

            if (hovered) {
                const [px] = global.get_pointer();
                const [bx] = info.bg.get_transformed_position();
                const localX = px - bx;
                if (info.bumpFactor < 0.02)
                    info.hoverX = localX;
                else
                    info.hoverX += (localX - info.hoverX) * 0.28;
            }

            info.bumpFactor += (targetBump - info.bumpFactor) * 0.24;
            info.canvas.queue_repaint();

            if (!hovered && info.bumpFactor < 0.005) {
                info.bumpFactor = 0.0;
                info.canvas.queue_repaint();
                info.animTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }

            return GLib.SOURCE_CONTINUE;
        });
    }

    _drawDock(info, area) {
        const [cw, ch] = area.get_surface_size();
        if (cw <= 4 || ch <= BUMP_PAD + 4)
            return;

        const cr = area.get_context();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const leftX = 0.75;
        const rightX = cw - 0.75;
        const topY = BUMP_PAD;
        const botY = ch - 0.75;
        const r = Math.min(20, (botY - topY) / 2 - 0.5);
        const bump = BUMP_HEIGHT * info.bumpFactor;
        const twoSigmaSq = 2 * BUMP_SIGMA * BUMP_SIGMA;

        const topStart = leftX + r;
        const topEnd = rightX - r;

        const smoothstep = (t) => {
            const c = Math.max(0, Math.min(1, t));
            return c * c * (3 - 2 * c);
        };

        const baseTopY = (x) => {
            if (x < topStart) {
                const dx = topStart - x;
                return topY + r - Math.sqrt(Math.max(0, r * r - dx * dx));
            }
            if (x > topEnd) {
                const dx = x - topEnd;
                return topY + r - Math.sqrt(Math.max(0, r * r - dx * dx));
            }
            return topY;
        };

        cr.newPath();
        cr.moveTo(leftX, topY + r);

        const step = 1.5;
        for (let x = leftX + step; x < rightX; x += step) {
            let y = baseTopY(x);
            if (bump > 0.1) {
                const dx = x - info.hoverX;
                const gauss = Math.exp(-(dx * dx) / twoSigmaSq);
                const fadeL = smoothstep((x - leftX) / (r + 8));
                const fadeR = smoothstep((rightX - x) / (r + 8));
                y -= bump * gauss * fadeL * fadeR;
            }
            cr.lineTo(x, y);
        }
        cr.lineTo(rightX, topY + r);

        cr.arc(rightX - r, botY - r, r, 0, 0.5 * Math.PI);
        cr.arc(leftX + r, botY - r, r, 0.5 * Math.PI, Math.PI);
        cr.closePath();

        // Fill with ThemeManager colors
        const hovered = Boolean(info.hoverBox.hover);
        const colors = this._themeManager
            ? this._themeManager.getDockCairoColors(hovered)
            : {
                gradient: true,
                start: [0.88, 0.90, 0.92, 0.25],
                end: [0.10, 0.12, 0.17, 0.44],
            };

        if (colors.gradient) {
            const pat = new Cairo.LinearGradient(0, topY - bump, 0, botY);
            pat.addColorStopRGBA(0, ...colors.start);
            pat.addColorStopRGBA(1, ...colors.end);
            cr.setSource(pat);
        } else {
            cr.setSourceRGBA(...colors.start);
        }
        cr.fillPreserve();

        // Luminous glass rim highlight that bends smoothly with the curve
        const rim = new Cairo.LinearGradient(0, topY - bump, 0, botY);
        rim.addColorStopRGBA(0, 1, 1, 1, hovered ? 0.68 : 0.48);
        rim.addColorStopRGBA(0.45, 1, 1, 1, hovered ? 0.24 : 0.16);
        rim.addColorStopRGBA(1, 1, 1, 1, hovered ? 0.30 : 0.20);
        cr.setSource(rim);
        cr.setLineWidth(1.25);
        cr.stroke();

        cr.$dispose();
    }

    _hookDock(container) {
        if (this._hooks.has(container))
            return;

        const dash = container.dash;
        const bg = dash._background;
        const hoverBox = container._box;

        hoverBox.add_style_class_name('liquid-glass-dock-box');
        dash.add_style_class_name('liquid-glass-dock');

        const canvas = new St.DrawingArea({
            name: 'liquidGlassDockCanvas',
            reactive: false,
        });
        bg.add_child(canvas);

        const info = {
            dash,
            bg,
            hoverBox,
            canvas,
            hoverX: 0,
            bumpFactor: 0.0,
            animTimerId: 0,
            hoverId: 0,
            sizeWId: 0,
            sizeHId: 0,
            styleId: 0,
            destroyId: 0,
            applyingStyle: false,
            destroyed: false,
        };

        const syncCanvasSize = () => {
            const w = Math.max(0, Math.round(bg.width));
            const h = Math.max(0, Math.round(bg.height));
            canvas.set_position(0, -BUMP_PAD);
            canvas.set_size(w, h + BUMP_PAD);
            canvas.queue_repaint();
        };

        const clearBgCss = () => {
            if (info.applyingStyle)
                return;
            info.applyingStyle = true;
            try {
                bg.set_style('background: transparent; background-color: transparent; border: none; box-shadow: none;');
            } finally {
                info.applyingStyle = false;
            }
        };

        canvas.connect('repaint', (area) => this._drawDock(info, area));

        info.sizeWId = bg.connect('notify::width', syncCanvasSize);
        info.sizeHId = bg.connect('notify::height', syncCanvasSize);
        info.styleId = bg.connect('notify::style', clearBgCss);

        info.hoverId = hoverBox.connect('notify::hover', () => {
            if (hoverBox.hover) {
                const [px] = global.get_pointer();
                const [bx] = bg.get_transformed_position();
                info.hoverX = px - bx;
            }
            this._ensureAnimTimer(info);
        });

        info.destroyId = container.connect('destroy', () => {
            this._unhookDock(container);
        });

        this._hooks.set(container, info);
        clearBgCss();
        syncCanvasSize();

        if (hoverBox.hover)
            this._ensureAnimTimer(info);
    }

    _unhookDock(container) {
        const info = this._hooks.get(container);
        if (!info)
            return;
        info.destroyed = true;

        if (info.animTimerId) {
            GLib.source_remove(info.animTimerId);
            info.animTimerId = 0;
        }

        try { info.hoverBox.disconnect(info.hoverId); } catch (_e) {}
        try { info.bg.disconnect(info.sizeWId); } catch (_e) {}
        try { info.bg.disconnect(info.sizeHId); } catch (_e) {}
        try { info.bg.disconnect(info.styleId); } catch (_e) {}
        try { container.disconnect(info.destroyId); } catch (_e) {}

        try {
            info.applyingStyle = true;
            if (info.canvas)
                info.canvas.destroy();
            info.bg.set_style(null);
            info.hoverBox.remove_style_class_name('liquid-glass-dock-box');
            info.dash.remove_style_class_name('liquid-glass-dock');
        } catch (_e) {}

        this._hooks.delete(container);
    }

    destroy() {
        if (this._themeManager && this._themeSignalId) {
            this._themeManager.disconnect(this._themeSignalId);
            this._themeSignalId = 0;
        }
        if (this._uiGroupSignalId) {
            Main.uiGroup.disconnect(this._uiGroupSignalId);
            this._uiGroupSignalId = 0;
        }
        for (const container of Array.from(this._hooks.keys()))
            this._unhookDock(container);
        for (const label of Array.from(this._labels.keys()))
            this._unhookLabel(label);
    }
};
