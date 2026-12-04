'use strict';

const { Clutter, Gio, GLib, Shell, St } = imports.gi;
const Cairo = imports.cairo;
const Main = imports.ui.main;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const { RoundedClipEffect } = Me.imports.theme;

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
        this._splashes = new Set();
        this._uiGroupSignalId = 0;
        this._themeSignalId = 0;
        this._clickSoundFile = Gio.File.new_for_path(`${Me.path}/sounds/dock-pop.ogg`);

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
        const sigma = this._themeManager ? this._themeManager.getTheme().blur : 0;
        for (const info of this._hooks.values()) {
            if (info.blurEffect && info.blurActor) {
                info.blurEffect.sigma = sigma;
                info.blurActor.visible = sigma > 0;
            }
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

        const blurActor = new St.Widget({
            name: 'liquidGlassDockBlur',
            reactive: false,
        });
        const blurEffect = new Shell.BlurEffect({
            brightness: 1.0,
            sigma: this._themeManager ? this._themeManager.getTheme().blur : 20,
            mode: Shell.BlurMode.BACKGROUND,
        });
        const blurClip = new RoundedClipEffect();
        blurActor.add_effect(blurEffect);
        blurActor.add_effect(blurClip);
        blurActor.visible = blurEffect.sigma > 0;
        bg.add_child(blurActor);

        const canvas = new St.DrawingArea({
            name: 'liquidGlassDockCanvas',
            reactive: false,
        });
        bg.add_child(canvas);

        const info = {
            dash,
            bg,
            hoverBox,
            blurActor,
            blurEffect,
            blurClip,
            canvas,
            hoverX: 0,
            bumpFactor: 0.0,
            animTimerId: 0,
            hoverId: 0,
            sizeWId: 0,
            sizeHId: 0,
            styleId: 0,
            destroyId: 0,
            clickCaptureId: 0,
            applyingStyle: false,
            destroyed: false,
        };

        const syncCanvasSize = () => {
            const w = Math.max(0, Math.round(bg.width));
            const h = Math.max(0, Math.round(bg.height));
            blurActor.set_position(0, 0);
            blurActor.set_size(w, h);
            blurClip.setBounds(w, h, Math.min(20, Math.max(0, h / 2 - 0.5)));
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

        info.clickCaptureId = global.stage.connect('captured-event', (_stage, event) => {
            if (info.destroyed || !dash.visible)
                return Clutter.EVENT_PROPAGATE;
            if (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === 1) {
                const src = event.get_source();
                if (src && dash.contains(src)) {
                    const iconActor = this._findDockIconActor(src, dash);
                    if (iconActor) {
                        this._bounceDockIcon(iconActor);
                        this._spawnWaterSplash(iconActor);
                        this._playClickSound();
                    }
                }
            }
            return Clutter.EVENT_PROPAGATE;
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
        try { global.stage.disconnect(info.clickCaptureId); } catch (_e) {}
        try { info.bg.disconnect(info.sizeWId); } catch (_e) {}
        try { info.bg.disconnect(info.sizeHId); } catch (_e) {}
        try { info.bg.disconnect(info.styleId); } catch (_e) {}
        try { container.disconnect(info.destroyId); } catch (_e) {}

        try {
            info.applyingStyle = true;
            if (info.blurActor)
                info.blurActor.destroy();
            if (info.canvas)
                info.canvas.destroy();
            info.bg.set_style(null);
            info.hoverBox.remove_style_class_name('liquid-glass-dock-box');
            info.dash.remove_style_class_name('liquid-glass-dock');
        } catch (_e) {}

        this._hooks.delete(container);
    }

    _findDockIconActor(source, dash) {
        let cur = source;
        while (cur && cur !== dash) {
            if (cur.icon && cur.icon._iconBin instanceof Clutter.Actor)
                return cur.icon._iconBin;
            if (cur._iconBin instanceof Clutter.Actor)
                return cur._iconBin;
            if (cur instanceof St.Button)
                return (cur.icon instanceof Clutter.Actor) ? cur.icon : cur;
            cur = cur.get_parent();
        }
        return null;
    }

    _bounceDockIcon(actor) {
        if (!actor || typeof actor.ease !== 'function')
            return;
        actor.remove_all_transitions();
        actor.set_pivot_point(0.5, 0.75);
        actor.translation_y = 0;
        actor.scale_x = 1.0;
        actor.scale_y = 1.0;

        actor.ease({
            translation_y: -10,
            scale_x: 1.20,
            scale_y: 1.20,
            duration: 90,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!actor.get_parent())
                    return;
                actor.ease({
                    translation_y: 0,
                    scale_x: 1.0,
                    scale_y: 1.0,
                    duration: 380,
                    mode: Clutter.AnimationMode.EASE_OUT_BOUNCE,
                });
            },
        });
    }

    _playClickSound() {
        try {
            if (!this._clickSoundFile || !this._clickSoundFile.query_exists(null))
                return;
            const player = global.display.get_sound_player();
            if (player)
                player.play_from_file(this._clickSoundFile, 'Dock icon click', null);
        } catch (_e) {}
    }

    _spawnWaterSplash(iconActor) {
        if (!iconActor || !iconActor.get_stage())
            return;

        const [ix, iy] = iconActor.get_transformed_position();
        const [iw, ih] = iconActor.get_transformed_size();
        if (iw <= 0 || ih <= 0)
            return;

        const W = 120;
        const H = 82;
        const originX = W * 0.5;
        const originY = H - 12;

        const cx = ix + iw * 0.5;
        const topY = iy + Math.min(8, ih * 0.14);

        const colors = this._themeManager
            ? this._themeManager.getDockCairoColors(true)
            : { start: [0.55, 0.80, 1.0, 0.8], end: [0.25, 0.55, 0.95, 0.85] };

        // Blend theme accent with crisp icy-water white-blue
        const tr = colors.start[0] * 0.45 + 0.55;
        const tg = colors.start[1] * 0.45 + 0.55;
        const tb = colors.start[2] * 0.40 + 0.60;

        // 7 water droplets fanning upward with slight organic variation
        const baseAngles = [-1.95, -1.78, -1.66, -1.57, -1.48, -1.36, -1.19];
        const drops = baseAngles.map((ang, idx) => {
            const angle = ang + (Math.random() - 0.5) * 0.14;
            const speed = (idx === 3 ? 255 : 185 + Math.random() * 65);
            return {
                x: originX + (idx - 3) * 3.5,
                y: originY,
                vx: Math.cos(angle) * speed,
                vy: Math.sin(angle) * speed,
                r: 2.1 + (idx === 2 || idx === 4 ? 1.4 : Math.random() * 1.4),
            };
        });

        const area = new St.DrawingArea({
            name: 'liquidDockSplash',
            reactive: false,
            x: Math.round(cx - originX),
            y: Math.round(topY - originY),
            width: W,
            height: H,
        });

        const startUs = GLib.get_monotonic_time();
        const durationMs = 430;
        const splash = { area, timerId: 0 };
        this._splashes.add(splash);

        area.connect('repaint', () => {
            const cr = area.get_context();
            const elapsedSec = Math.max(0, (GLib.get_monotonic_time() - startUs) / 1000000);
            const t = Math.min(1, (elapsedSec * 1000) / durationMs);
            const gravity = 620;

            // Subtle expanding water ripple at splash base
            if (t < 0.65) {
                const rt = t / 0.65;
                const rx = 5 + rt * 22;
                const ry = 1.6 + rt * 4.5;
                const ra = (1 - rt) * 0.55;
                cr.save();
                cr.translate(originX, originY);
                cr.scale(1, ry / rx);
                cr.arc(0, 0, rx, 0, Math.PI * 2);
                cr.setSourceRGBA(1, 1, 1, ra);
                cr.setLineWidth(1.4);
                cr.stroke();
                cr.restore();
            }

            // Droplets
            const alpha = t < 0.6 ? 0.92 : Math.max(0, 0.92 * (1 - (t - 0.6) / 0.4));
            for (const d of drops) {
                const px = d.x + d.vx * elapsedSec;
                const py = d.y + d.vy * elapsedSec + 0.5 * gravity * elapsedSec * elapsedSec;
                const curVy = d.vy + gravity * elapsedSec;
                const radius = Math.max(0.7, d.r * (1 - t * 0.45));

                if (px < -10 || px > W + 10 || py < -10 || py > H + 10)
                    continue;

                const ang = Math.atan2(curVy, d.vx);
                const stretch = 1.0 + Math.min(0.65, Math.hypot(d.vx, curVy) / 360);

                cr.save();
                cr.translate(px, py);
                cr.rotate(ang);
                cr.scale(stretch, 1.0);
                cr.arc(0, 0, radius, 0, Math.PI * 2);
                cr.setSourceRGBA(tr, tg, tb, alpha * 0.85);
                cr.fillPreserve();
                cr.setSourceRGBA(1, 1, 1, alpha * 0.72);
                cr.setLineWidth(0.8);
                cr.stroke();

                // Specular highlight dot
                cr.arc(-radius * 0.25, -radius * 0.25, radius * 0.36, 0, Math.PI * 2);
                cr.setSourceRGBA(1, 1, 1, alpha * 0.9);
                cr.fill();
                cr.restore();
            }

            cr.$dispose();
        });

        Main.uiGroup.add_child(area);
        area.queue_repaint();

        splash.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_MS, () => {
            const elapsedMs = (GLib.get_monotonic_time() - startUs) / 1000;
            if (elapsedMs >= durationMs || !area.get_parent()) {
                splash.timerId = 0;
                this._splashes.delete(splash);
                if (area.get_parent())
                    area.destroy();
                return GLib.SOURCE_REMOVE;
            }
            area.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        for (const splash of Array.from(this._splashes)) {
            if (splash.timerId) {
                GLib.source_remove(splash.timerId);
                splash.timerId = 0;
            }
            try {
                if (splash.area && splash.area.get_parent())
                    splash.area.destroy();
            } catch (_e) {}
        }
        this._splashes.clear();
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
