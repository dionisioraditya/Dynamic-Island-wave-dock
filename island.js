'use strict';

const { Clutter, Gio, GLib, Pango, St, Shell } = imports.gi;
const Main = imports.ui.main;
const Slider = imports.ui.slider;
const SystemActions = imports.misc.systemActions;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const { THEME_PRESETS, hslToRgb } = Me.imports.theme;

const COLLAPSED_MAX_WIDTH = 400;
const EXPANDED_WIDTH = 420;
const MEDIA_CARD_WIDTH = EXPANDED_WIDTH - 28;
const TOP_MARGIN = 8;
const ANIM_DURATION = 240;

/**
 * Single centered Dynamic Island that replaces the top panel.
 * Clicking expands it into a quick control center with media, toggles, and sliders.
 */
var DynamicIsland = class DynamicIsland {
    constructor(services, themeManager) {
        this._services = services;
        this._themeManager = themeManager;
        this._expanded = false;
        this._animating = false;
        this._themeMode = false;
        this._activeColorSlot = 'color1';
        this._updatingThemeUI = false;
        this._destroyed = false;
        this._serviceSignals = [];
        this._themeSignalId = 0;
        this._screencastSignalId = 0;
        this._notifSignalId = 0;
        this._origDateMenuSource = null;
        this._recTimerId = 0;
        this._recStartTime = 0;
        this._stageCaptureId = 0;
        this._focusWindowSignalId = 0;
        this._pointerPollId = 0;
        this._prevButtonsPressed = false;
        this._monitorSignalId = 0;
        this._panelBoxShowId = 0;
        this._panelShowId = 0;
        this._updatingSliders = false;
        this._mediaCards = new Map();
        this._mediaOrder = [];
        this._mediaIndex = 0;
        this._lastMediaScrollTime = 0;
        this._lastTimeText = null;
        this._lastShortDateText = null;
        this._lastFullDateText = null;

        this._hideDefaultTopBar();

        this._buildUI();
        this._connectServices();
        this._syncAll();
        this._applyTheme();
        this._syncThemeEditor();
        this._reposition();

        this._monitorSignalId = Main.layoutManager.connect('monitors-changed', () => {
            this._reposition();
        });
    }

    _hideDefaultTopBar() {
        const panelBox = Main.layoutManager.panelBox;
        const panel = Main.panel;

        if (Main.layoutManager._findActor(panelBox) !== -1) {
            Main.layoutManager._untrackActor(panelBox);
            Main.layoutManager._trackActor(panelBox, {
                affectsStruts: false,
                trackFullscreen: false,
            });
        }

        this._panelBoxShowId = panelBox.connect('show', () => {
            if (!this._destroyed)
                panelBox.hide();
        });
        this._panelShowId = panel.connect('show', () => {
            if (!this._destroyed)
                panel.hide();
        });

        panel.hide();
        panelBox.hide();
    }

    _restoreDefaultTopBar() {
        const panelBox = Main.layoutManager.panelBox;
        const panel = Main.panel;

        if (this._panelBoxShowId) {
            panelBox.disconnect(this._panelBoxShowId);
            this._panelBoxShowId = 0;
        }
        if (this._panelShowId) {
            panel.disconnect(this._panelShowId);
            this._panelShowId = 0;
        }

        if (Main.layoutManager._findActor(panelBox) !== -1) {
            Main.layoutManager._untrackActor(panelBox);
            Main.layoutManager._trackActor(panelBox, {
                affectsStruts: true,
                trackFullscreen: true,
            });
        }

        panelBox.show();
        panel.show();
    }

    _buildUI() {
        // Outer chrome wrapper positioned at top-center of primary monitor
        this._chrome = new St.Widget({
            name: 'liquidIslandChrome',
            layout_manager: new Clutter.BinLayout(),
            reactive: false,
            width: EXPANDED_WIDTH,
            x_expand: false,
            y_expand: false,
        });

        // Main morphing pill/card container
        this._island = new St.BoxLayout({
            style_class: 'liquid-island-pill',
            vertical: true,
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._island.connect('notify::hover', () => this._applyTheme());
        this._island.connect('button-press-event', (_actor, event) => {
            if (!this._expanded) {
                const src = event.get_source();
                if (src && (this._recPill.contains(src) || this._activitiesBtn.contains(src)))
                    return Clutter.EVENT_PROPAGATE;
                this.expand();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._buildCollapsedRow();
        this._buildExpandedBody();

        this._island.add_child(this._collapsedRow);
        this._island.add_child(this._expandedBody);

        this._chrome.add_child(this._island);
        Main.layoutManager.addChrome(this._chrome, {
            affectsStruts: false,
            trackFullscreen: true,
        });
    }

    _buildCollapsedRow() {
        this._collapsedRow = new St.BoxLayout({
            style_class: 'liquid-island-collapsed-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        // Left: Activities quick button
        this._activitiesBtn = new St.Button({
            style_class: 'island-chip-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'view-app-grid-symbolic',
                icon_size: 14,
                style_class: 'island-icon-muted',
            }),
        });
        this._activitiesBtn.connect('clicked', () => {
            Main.overview.toggle();
        });

        // Center: Clock + optional mini media badge
        this._centerGroup = new St.BoxLayout({
            style_class: 'island-center-group',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });

        this._clockLabel = new St.Label({
            style_class: 'island-clock-label',
            text: '--:--',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._dateDotLabel = new St.Label({
            style_class: 'island-date-label',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._miniMediaBox = new St.BoxLayout({
            style_class: 'island-mini-media',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._miniMediaDot = new St.Widget({
            style_class: 'island-media-pulse',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._miniMediaLabel = new St.Label({
            style_class: 'island-mini-media-text',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._miniMediaLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._miniMediaBox.add_child(this._miniMediaDot);
        this._miniMediaBox.add_child(this._miniMediaLabel);

        this._centerGroup.add_child(this._clockLabel);
        this._centerGroup.add_child(this._dateDotLabel);
        this._centerGroup.add_child(this._miniMediaBox);

        // Live Screen Recording Stop Pill (appears when GNOME Screenshot Recording is active)
        this._recPill = new St.Button({
            style_class: 'island-rec-pill',
            can_focus: true,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const recPillBox = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 5px;',
        });
        const recDot = new St.Widget({
            style_class: 'island-rec-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._recPillLabel = new St.Label({
            style_class: 'island-rec-text',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const recStopIcon = new St.Icon({
            icon_name: 'media-playback-stop-symbolic',
            icon_size: 12,
            style_class: 'island-rec-stop-icon',
        });
        recPillBox.add_child(recDot);
        recPillBox.add_child(this._recPillLabel);
        recPillBox.add_child(recStopIcon);
        this._recPill.set_child(recPillBox);
        this._recPill.connect('clicked', () => {
            if (Main.screenshotUI && Main.screenshotUI.screencast_in_progress)
                Main.screenshotUI.stopScreencast();
        });
        this._centerGroup.add_child(this._recPill);

        // Right: Compact system icons (Wi-Fi, Volume, Battery)
        this._statusGroup = new St.BoxLayout({
            style_class: 'island-status-group',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._notifIcon = new St.Icon({
            icon_name: 'preferences-system-notifications-symbolic',
            icon_size: 13,
            style_class: 'island-notif-icon',
            visible: false,
        });
        this._wifiIcon = new St.Icon({
            icon_name: 'network-wireless-signal-excellent-symbolic',
            icon_size: 14,
            style_class: 'island-status-icon',
        });
        this._volIcon = new St.Icon({
            icon_name: 'audio-volume-high-symbolic',
            icon_size: 14,
            style_class: 'island-status-icon',
        });
        this._batBox = new St.BoxLayout({
            style_class: 'island-battery-pill',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._batIcon = new St.Icon({
            icon_name: 'battery-good-symbolic',
            icon_size: 14,
            style_class: 'island-status-icon',
        });
        this._batLabel = new St.Label({
            style_class: 'island-bat-text',
            text: '100%',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._batBox.add_child(this._batIcon);
        this._batBox.add_child(this._batLabel);

        this._statusGroup.add_child(this._notifIcon);
        this._statusGroup.add_child(this._wifiIcon);
        this._statusGroup.add_child(this._volIcon);
        this._statusGroup.add_child(this._batBox);

        this._collapsedRow.add_child(this._activitiesBtn);
        this._collapsedRow.add_child(this._centerGroup);
        this._collapsedRow.add_child(this._statusGroup);
    }

    _buildExpandedBody() {
        this._expandedBody = new St.BoxLayout({
            style_class: 'liquid-island-expanded-body',
            vertical: true,
            visible: false,
            opacity: 0,
        });

        // 1. Header row: Clickable Date (opens Calendar & Notifications) + Quick actions
        const headerRow = new St.BoxLayout({
            style_class: 'island-exp-header',
            vertical: false,
        });

        this._expDateBtn = new St.Button({
            style_class: 'island-exp-date-btn',
            can_focus: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const expDateBox = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 6px;',
        });
        const expCalIcon = new St.Icon({
            icon_name: 'x-office-calendar-symbolic',
            icon_size: 14,
            style_class: 'island-exp-cal-icon',
        });
        this._expDateLabel = new St.Label({
            style_class: 'island-exp-date',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        expDateBox.add_child(expCalIcon);
        expDateBox.add_child(this._expDateLabel);
        this._expDateBtn.set_child(expDateBox);
        this._expDateBtn.connect('clicked', () => this._openDateMenu());

        const makeHeaderIconBtn = (iconName, onClick) => {
            const btn = new St.Button({
                style_class: 'island-header-action-btn',
                child: new St.Icon({ icon_name: iconName, icon_size: 15 }),
            });
            btn.connect('clicked', onClick);
            return btn;
        };

        this._notifBtn = makeHeaderIconBtn('preferences-system-notifications-symbolic', () => {
            this._openDateMenu();
        });
        const overviewBtn = makeHeaderIconBtn('focus-windows-symbolic', () => {
            this.collapse();
            Main.overview.toggle();
        });
        const settingsBtn = makeHeaderIconBtn('emblem-system-symbolic', () => {
            this.collapse();
            const app = Shell.AppSystem.get_default().lookup_app('gnome-control-center.desktop');
            if (app) app.activate();
        });
        const lockBtn = makeHeaderIconBtn('system-lock-screen-symbolic', () => {
            this.collapse();
            SystemActions.getDefault().activateLockScreen();
        });
        this._editThemeBtn = makeHeaderIconBtn('document-edit-symbolic', () => {
            this._setThemeMode(!this._themeMode);
        });

        headerRow.add_child(this._expDateBtn);
        headerRow.add_child(this._notifBtn);
        headerRow.add_child(overviewBtn);
        headerRow.add_child(settingsBtn);
        headerRow.add_child(lockBtn);
        headerRow.add_child(this._editThemeBtn);

        this._mainView = new St.BoxLayout({
            style_class: 'island-subview',
            vertical: true,
        });

        // Screen Recording Banner (visible in expanded view while recording)
        this._recBanner = new St.BoxLayout({
            style_class: 'island-rec-banner',
            vertical: false,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const recBannerDot = new St.Widget({
            style_class: 'island-rec-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._recBannerLabel = new St.Label({
            style_class: 'island-rec-banner-text',
            text: 'Recording  0:00',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const recBannerStopBtn = new St.Button({
            style_class: 'island-rec-banner-stop',
            label: 'Stop',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        recBannerStopBtn.connect('clicked', () => {
            if (Main.screenshotUI && Main.screenshotUI.screencast_in_progress)
                Main.screenshotUI.stopScreencast();
        });
        this._recBanner.add_child(recBannerDot);
        this._recBanner.add_child(this._recBannerLabel);
        this._recBanner.add_child(recBannerStopBtn);

        // 2. Horizontal Scrollable Media Player Carousel
        this._mediaSection = new St.BoxLayout({
            style_class: 'island-media-section',
            vertical: true,
        });

        this._mediaViewport = new St.Widget({
            style_class: 'island-media-viewport',
            layout_manager: new Clutter.BinLayout(),
            width: MEDIA_CARD_WIDTH,
            clip_to_allocation: true,
            reactive: true,
        });
        this._mediaTrack = new St.BoxLayout({
            style_class: 'island-media-track',
            vertical: false,
            x_align: Clutter.ActorAlign.START,
        });
        this._mediaViewport.add_child(this._mediaTrack);

        this._mediaViewport.connect('scroll-event', (_actor, event) => {
            return this._onMediaScroll(event);
        });

        this._mediaDotsBox = new St.BoxLayout({
            style_class: 'island-media-dots',
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._mediaSection.add_child(this._mediaViewport);
        this._mediaSection.add_child(this._mediaDotsBox);

        this._placeholderMediaCard = this._createMediaCard(null);
        this._mediaTrack.add_child(this._placeholderMediaCard.card);

        // 3. Quick Toggles Grid (Wi-Fi, Bluetooth, Audio)
        const togglesRow = new St.BoxLayout({
            style_class: 'island-toggles-row',
            vertical: false,
        });

        this._wifiToggleBtn = this._createTogglePill('network-wireless-symbolic', 'Wi-Fi', () => {
            this._services.toggleWifi();
        });
        this._btToggleBtn = this._createTogglePill('bluetooth-active-symbolic', 'Bluetooth', () => {
            this._services.toggleBluetooth();
        });
        this._muteToggleBtn = this._createTogglePill('audio-volume-high-symbolic', 'Audio', () => {
            this._services.toggleMute();
        });

        togglesRow.add_child(this._wifiToggleBtn.btn);
        togglesRow.add_child(this._btToggleBtn.btn);
        togglesRow.add_child(this._muteToggleBtn.btn);

        // 4. Sliders (Volume & Brightness)
        const slidersBox = new St.BoxLayout({
            style_class: 'island-sliders-box',
            vertical: true,
        });

        this._volSliderRow = this._createSliderRow('audio-volume-high-symbolic', (val) => {
            if (!this._updatingSliders)
                this._services.setVolume(val);
        });
        this._brightSliderRow = this._createSliderRow('display-brightness-symbolic', (val) => {
            if (!this._updatingSliders)
                this._services.setBrightness(val);
        });

        slidersBox.add_child(this._volSliderRow.row);
        slidersBox.add_child(this._brightSliderRow.row);

        this._mainView.add_child(this._recBanner);
        this._mainView.add_child(this._mediaSection);
        this._mainView.add_child(togglesRow);
        this._mainView.add_child(slidersBox);

        this._buildThemeView();

        this._expandedBody.add_child(headerRow);
        this._expandedBody.add_child(this._mainView);
        this._expandedBody.add_child(this._themeView);
    }

    _buildThemeView() {
        this._themeView = new St.BoxLayout({
            style_class: 'island-subview',
            vertical: true,
            visible: false,
        });

        // Row 1: Gradient slide switch + Top/Bottom slot selector + Reset
        const modeRow = new St.BoxLayout({
            style_class: 'theme-mode-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const gradLabel = new St.Label({
            style_class: 'theme-section-label',
            text: 'Gradient',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._gradientSwitch = this._createSlideSwitch(true, (state) => {
            if (this._updatingThemeUI)
                return;
            if (!state)
                this._activeColorSlot = 'color1';
            this._themeManager.updateTheme({ gradient: state });
            this._syncThemeEditor();
        });

        this._slotBox = new St.BoxLayout({
            style_class: 'theme-slot-box',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._slot1Btn = this._createSlotButton('Top', 'color1');
        this._slot2Btn = this._createSlotButton('Bottom', 'color2');
        this._slotBox.add_child(this._slot1Btn.btn);
        this._slotBox.add_child(this._slot2Btn.btn);

        const modeSpacer = new St.Widget({ x_expand: true });

        const resetBtn = new St.Button({
            style_class: 'theme-reset-btn',
            label: 'Reset',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        resetBtn.connect('clicked', () => {
            this._themeManager.reset();
            this._syncThemeEditor();
        });

        modeRow.add_child(gradLabel);
        modeRow.add_child(this._gradientSwitch.btn);
        modeRow.add_child(this._slotBox);
        modeRow.add_child(modeSpacer);
        modeRow.add_child(resetBtn);

        // Row 2: Animation Bounce switch + Spring/Bounce style selector
        const animRow = new St.BoxLayout({
            style_class: 'theme-mode-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const bounceLabel = new St.Label({
            style_class: 'theme-section-label',
            text: 'Bounce',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._bounceSwitch = this._createSlideSwitch(true, (state) => {
            if (this._updatingThemeUI)
                return;
            this._themeManager.updateTheme({ bounce: state });
            this._syncThemeEditor();
        });

        this._bounceStyleBox = new St.BoxLayout({
            style_class: 'theme-slot-box',
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const makeBounceStyleBtn = (labelText, modeKey) => {
            const btn = new St.Button({
                style_class: 'theme-slot-btn',
                label: labelText,
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            btn.connect('clicked', () => {
                this._themeManager.updateTheme({ bounceMode: modeKey });
                this._syncThemeEditor();
            });
            return btn;
        };

        this._springBtn = makeBounceStyleBtn('Spring', 'back');
        this._bounceBtn = makeBounceStyleBtn('Bounce', 'bounce');
        this._bounceStyleBox.add_child(this._springBtn);
        this._bounceStyleBox.add_child(this._bounceBtn);

        animRow.add_child(bounceLabel);
        animRow.add_child(this._bounceSwitch.btn);
        animRow.add_child(this._bounceStyleBox);

        // Row 2: Preset Swatches + Live Hex Preview
        const swatchesRow = new St.BoxLayout({
            style_class: 'theme-swatches-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const swatchesBox = new St.BoxLayout({
            style_class: 'theme-swatches-list',
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._swatchBtns = THEME_PRESETS.map((preset) => {
            const btn = new St.Button({
                style_class: 'theme-swatch-btn',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Widget({
                    style_class: 'theme-swatch-dot',
                    style: `background-color: hsl(${preset.h}, ${preset.s}%, ${preset.l}%);`,
                }),
            });
            // Use exact RGB computed via ThemeManager helper style below
            btn.connect('clicked', () => {
                const slot = this._activeColorSlot;
                this._themeManager.updateTheme({
                    [slot]: { h: preset.h, s: preset.s, l: preset.l },
                });
                this._syncThemeEditor();
            });
            swatchesBox.add_child(btn);
            return { btn, preset };
        });

        this._hexBadge = new St.Label({
            style_class: 'theme-hex-badge',
            text: '#FFFFFF',
            y_align: Clutter.ActorAlign.CENTER,
        });

        swatchesRow.add_child(swatchesBox);
        swatchesRow.add_child(this._hexBadge);

        // Row 3: Live Sliders (Opacity, Hue, Saturation, Lightness)
        const themeSlidersBox = new St.BoxLayout({
            style_class: 'island-sliders-box',
            vertical: true,
        });

        this._alphaSlider = this._createLabeledSlider('Opacity', (val) => {
            if (this._updatingThemeUI)
                return;
            const alpha = 0.10 + val * 0.85;
            this._alphaSlider.valLabel.text = `${Math.round(alpha * 100)}%`;
            this._themeManager.updateTheme({ transparency: alpha });
        });

        this._hueSlider = this._createLabeledSlider('Hue', (val) => {
            if (this._updatingThemeUI)
                return;
            const h = Math.round(val * 360);
            this._hueSlider.valLabel.text = `${h}°`;
            const slot = this._activeColorSlot;
            this._themeManager.updateTheme({ [slot]: { h } });
            this._updateColorBadges();
        });

        this._satSlider = this._createLabeledSlider('Sat', (val) => {
            if (this._updatingThemeUI)
                return;
            const s = Math.round(val * 100);
            this._satSlider.valLabel.text = `${s}%`;
            const slot = this._activeColorSlot;
            this._themeManager.updateTheme({ [slot]: { s } });
            this._updateColorBadges();
        });

        this._lightSlider = this._createLabeledSlider('Light', (val) => {
            if (this._updatingThemeUI)
                return;
            const l = Math.round(val * 100);
            this._lightSlider.valLabel.text = `${l}%`;
            const slot = this._activeColorSlot;
            this._themeManager.updateTheme({ [slot]: { l } });
            this._updateColorBadges();
        });

        this._speedSlider = this._createLabeledSlider('Speed', (val) => {
            if (this._updatingThemeUI)
                return;
            const ms = Math.round(150 + val * 400);
            this._speedSlider.valLabel.text = `${ms}ms`;
            this._themeManager.updateTheme({ animDuration: ms });
        });

        themeSlidersBox.add_child(this._alphaSlider.row);
        themeSlidersBox.add_child(this._hueSlider.row);
        themeSlidersBox.add_child(this._satSlider.row);
        themeSlidersBox.add_child(this._lightSlider.row);
        themeSlidersBox.add_child(this._speedSlider.row);

        this._themeView.add_child(modeRow);
        this._themeView.add_child(animRow);
        this._themeView.add_child(swatchesRow);
        this._themeView.add_child(themeSlidersBox);
    }

    _createSlideSwitch(initialState, onToggle) {
        const btn = new St.Button({
            style_class: 'theme-slide-switch',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const track = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: 32,
            height: 16,
        });
        const thumb = new St.Widget({
            style_class: 'theme-slide-thumb',
            width: 16,
            height: 16,
            x: 0,
            y: 0,
        });
        track.add_child(thumb);
        btn.set_child(track);

        let state = Boolean(initialState);
        const setVisual = (next, animate) => {
            state = Boolean(next);
            if (state)
                btn.add_style_class_name('checked');
            else
                btn.remove_style_class_name('checked');
            const targetX = state ? 16 : 0;
            if (animate) {
                thumb.remove_all_transitions();
                thumb.ease({
                    x: targetX,
                    duration: 140,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                thumb.x = targetX;
            }
        };

        setVisual(state, false);
        btn.connect('clicked', () => {
            setVisual(!state, true);
            onToggle(state);
        });

        return {
            btn,
            setState: (next) => setVisual(next, false),
        };
    }

    _createSlotButton(labelText, slotKey) {
        const btn = new St.Button({
            style_class: 'theme-slot-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const box = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 5px;',
        });
        const dot = new St.Widget({
            style_class: 'theme-slot-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: labelText,
            style_class: 'theme-slot-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(dot);
        box.add_child(label);
        btn.set_child(box);

        btn.connect('clicked', () => {
            this._activeColorSlot = slotKey;
            this._syncThemeEditor();
        });

        return { btn, dot, label };
    }

    _createLabeledSlider(nameText, onChange) {
        const row = new St.BoxLayout({
            style_class: 'island-slider-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const nameLabel = new St.Label({
            text: nameText,
            style_class: 'theme-slider-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const slider = new Slider.Slider(0.5);
        slider.x_expand = true;
        slider.connect('notify::value', () => onChange(slider.value));
        const valLabel = new St.Label({
            text: '50%',
            style_class: 'island-slider-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(nameLabel);
        row.add_child(slider);
        row.add_child(valLabel);
        return { row, slider, valLabel };
    }

    _setThemeMode(enabled) {
        this._themeMode = Boolean(enabled);
        this._mainView.visible = !this._themeMode;
        this._themeView.visible = this._themeMode;
        if (this._expanded) {
            this._island.remove_all_transitions();
            this._island.set_height(-1);
        }
        if (this._themeMode) {
            this._editThemeBtn.add_style_class_name('active');
            this._syncThemeEditor();
        } else {
            this._editThemeBtn.remove_style_class_name('active');
        }
    }

    _updateColorBadges() {
        if (!this._themeManager)
            return;
        const c1Css = this._themeManager.getColorCss('color1', 1.0);
        const c2Css = this._themeManager.getColorCss('color2', 1.0);
        this._slot1Btn.dot.style = `background-color: ${c1Css};`;
        this._slot2Btn.dot.style = `background-color: ${c2Css};`;
        this._hexBadge.text = this._themeManager.getColorHex(this._activeColorSlot);
    }

    _syncThemeEditor() {
        if (!this._themeManager || !this._themeView)
            return;
        this._updatingThemeUI = true;
        try {
            const t = this._themeManager.getTheme();
            this._gradientSwitch.setState(t.gradient);
            this._slotBox.visible = t.gradient;

            this._bounceSwitch.setState(t.bounce);
            this._bounceStyleBox.visible = t.bounce;
            if (t.bounceMode === 'bounce') {
                this._bounceBtn.add_style_class_name('active');
                this._springBtn.remove_style_class_name('active');
            } else {
                this._springBtn.add_style_class_name('active');
                this._bounceBtn.remove_style_class_name('active');
            }

            if (!t.gradient)
                this._activeColorSlot = 'color1';

            if (this._activeColorSlot === 'color1') {
                this._slot1Btn.btn.add_style_class_name('active');
                this._slot2Btn.btn.remove_style_class_name('active');
            } else {
                this._slot1Btn.btn.remove_style_class_name('active');
                this._slot2Btn.btn.add_style_class_name('active');
            }

            const activeColor = t[this._activeColorSlot];
            this._alphaSlider.slider.value = (t.transparency - 0.10) / 0.85;
            this._alphaSlider.valLabel.text = `${Math.round(t.transparency * 100)}%`;

            this._hueSlider.slider.value = activeColor.h / 360;
            this._hueSlider.valLabel.text = `${activeColor.h}°`;

            this._satSlider.slider.value = activeColor.s / 100;
            this._satSlider.valLabel.text = `${activeColor.s}%`;

            this._lightSlider.slider.value = activeColor.l / 100;
            this._lightSlider.valLabel.text = `${activeColor.l}%`;

            this._speedSlider.slider.value = (t.animDuration - 150) / 400;
            this._speedSlider.valLabel.text = `${t.animDuration}ms`;

            this._swatchBtns.forEach(({ btn, preset }) => {
                const { r, g, b } = hslToRgb(preset.h, preset.s, preset.l);
                btn.get_child().style = `background-color: rgb(${r}, ${g}, ${b});`;
                const match =
                    Math.abs(activeColor.h - preset.h) <= 4 &&
                    Math.abs(activeColor.s - preset.s) <= 4 &&
                    Math.abs(activeColor.l - preset.l) <= 4;
                if (match)
                    btn.add_style_class_name('active');
                else
                    btn.remove_style_class_name('active');
            });

            this._updateColorBadges();
        } finally {
            this._updatingThemeUI = false;
        }
    }

    _applyTheme() {
        if (!this._island || !this._themeManager)
            return;
        this._island.set_style(
            this._themeManager.getIslandStyle(this._expanded, Boolean(this._island.hover))
        );
    }

    _createTogglePill(iconName, text, onClick) {
        const btn = new St.Button({
            style_class: 'island-toggle-pill',
            x_expand: true,
            can_focus: true,
        });
        const box = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER });
        const icon = new St.Icon({ icon_name: iconName, icon_size: 15, style_class: 'island-toggle-icon' });
        const label = new St.Label({ text, style_class: 'island-toggle-label', y_align: Clutter.ActorAlign.CENTER, x_expand: true });
        box.add_child(icon);
        box.add_child(label);
        btn.set_child(box);
        btn.connect('clicked', onClick);
        return { btn, icon, label };
    }

    _createSliderRow(iconName, onChange) {
        const row = new St.BoxLayout({
            style_class: 'island-slider-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const icon = new St.Icon({ icon_name: iconName, icon_size: 15, style_class: 'island-slider-icon' });
        const slider = new Slider.Slider(0.5);
        slider.x_expand = true;
        slider.connect('notify::value', () => onChange(slider.value));
        const pctLabel = new St.Label({ text: '50%', style_class: 'island-slider-pct', y_align: Clutter.ActorAlign.CENTER });
        row.add_child(icon);
        row.add_child(slider);
        row.add_child(pctLabel);
        return { row, icon, slider, pctLabel };
    }

    _connectServices() {
        const bind = (sig, fn) => {
            this._serviceSignals.push(this._services.connect(sig, fn));
        };
        bind('clock-changed', () => this._syncClock());
        bind('battery-changed', () => this._syncBattery());
        bind('network-changed', () => this._syncNetwork());
        bind('volume-changed', () => this._syncVolume());
        bind('brightness-changed', () => this._syncBrightness());
        bind('bluetooth-changed', () => this._syncBluetooth());
        bind('media-changed', () => this._syncMedia());
        if (this._themeManager) {
            this._themeSignalId = this._themeManager.connect('changed', () => {
                this._applyTheme();
            });
        }
        if (Main.screenshotUI) {
            this._screencastSignalId = Main.screenshotUI.connect(
                'notify::screencast-in-progress',
                () => this._syncScreencast()
            );
        }
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (dateMenu && dateMenu._indicator) {
            this._notifSignalId = dateMenu._indicator.connect('notify::visible', () => {
                this._syncNotifications();
            });
        }
    }

    _syncAll() {
        this._syncClock();
        this._syncBattery();
        this._syncNetwork();
        this._syncVolume();
        this._syncBrightness();
        this._syncBluetooth();
        this._syncMedia();
        this._syncScreencast();
        this._syncNotifications();
    }

    _syncNotifications() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        const hasUnread = Boolean(dateMenu && dateMenu._indicator && dateMenu._indicator.visible);
        this._notifIcon.visible = hasUnread;
        if (hasUnread)
            this._notifBtn.add_style_class_name('has-notif');
        else
            this._notifBtn.remove_style_class_name('has-notif');
        this._reposition();
    }

    _openDateMenu() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (!dateMenu || !dateMenu.menu)
            return;
        if (!this._origDateMenuSource)
            this._origDateMenuSource = dateMenu.menu.sourceActor;
        dateMenu.menu.sourceActor = this._collapsedRow;
        if (dateMenu.menu._boxPointer)
            dateMenu.menu._boxPointer.setPosition(this._collapsedRow, 0.5);
        this.collapse();
        dateMenu.menu.open(true);
    }

    _syncScreencast() {
        const active = Boolean(Main.screenshotUI && Main.screenshotUI.screencast_in_progress);
        this._recPill.visible = active;
        this._recBanner.visible = active;
        this._dateDotLabel.visible = !active;

        if (active) {
            if (!this._recStartTime)
                this._recStartTime = GLib.get_monotonic_time();
            this._updateRecElapsed();
            if (!this._recTimerId) {
                this._recTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                    if (this._destroyed || !Main.screenshotUI || !Main.screenshotUI.screencast_in_progress) {
                        this._recTimerId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._updateRecElapsed();
                    return GLib.SOURCE_CONTINUE;
                });
            }
        } else {
            this._recStartTime = 0;
            if (this._recTimerId) {
                GLib.source_remove(this._recTimerId);
                this._recTimerId = 0;
            }
        }
        this._reposition();
    }

    _updateRecElapsed() {
        const secs = Math.max(0, Math.floor((GLib.get_monotonic_time() - this._recStartTime) / 1000000));
        const mins = Math.floor(secs / 60);
        const rem = String(secs % 60).padStart(2, '0');
        const formatted = `${mins}:${rem}`;
        this._recPillLabel.text = formatted;
        this._recBannerLabel.text = `Recording  ${formatted}`;
    }

    _syncClock() {
        const info = this._services.getClockInfo();
        if (info.time !== this._lastTimeText) {
            this._lastTimeText = info.time;
            this._clockLabel.text = info.time;
        }
        const shortText = `•  ${info.shortDate}`;
        if (shortText !== this._lastShortDateText) {
            this._lastShortDateText = shortText;
            this._dateDotLabel.text = shortText;
        }
        if (info.fullDate !== this._lastFullDateText) {
            this._lastFullDateText = info.fullDate;
            this._expDateLabel.text = info.fullDate;
        }
    }

    _syncBattery() {
        const bat = this._services.getBatteryInfo();
        this._batBox.visible = bat.present;
        if (bat.present) {
            this._batIcon.icon_name = bat.iconName;
            this._batLabel.text = `${bat.percentage}%`;
        }
    }

    _syncNetwork() {
        const net = this._services.getNetworkInfo();
        this._wifiIcon.icon_name = net.iconName;
        this._wifiToggleBtn.icon.icon_name = net.iconName;
        this._wifiToggleBtn.label.text = net.label;
        if (net.wirelessEnabled)
            this._wifiToggleBtn.btn.add_style_class_name('active');
        else
            this._wifiToggleBtn.btn.remove_style_class_name('active');
    }

    _syncVolume() {
        const vol = this._services.getVolumeInfo();
        this._volIcon.icon_name = vol.iconName;
        this._volSliderRow.icon.icon_name = vol.iconName;
        this._muteToggleBtn.icon.icon_name = vol.iconName;
        this._muteToggleBtn.label.text = vol.muted ? 'Muted' : 'Audio';
        if (!vol.muted)
            this._muteToggleBtn.btn.add_style_class_name('active');
        else
            this._muteToggleBtn.btn.remove_style_class_name('active');

        this._updatingSliders = true;
        this._volSliderRow.slider.value = vol.value;
        this._volSliderRow.pctLabel.text = `${Math.round(vol.value * 100)}%`;
        this._updatingSliders = false;
    }

    _syncBrightness() {
        const br = this._services.getBrightnessInfo();
        this._brightSliderRow.row.visible = br.available;
        if (br.available) {
            this._updatingSliders = true;
            this._brightSliderRow.slider.value = br.value;
            this._brightSliderRow.pctLabel.text = `${Math.round(br.value * 100)}%`;
            this._updatingSliders = false;
        }
    }

    _syncBluetooth() {
        const bt = this._services.getBluetoothInfo();
        this._btToggleBtn.btn.visible = bt.available;
        if (bt.available) {
            this._btToggleBtn.icon.icon_name = bt.powered
                ? 'bluetooth-active-symbolic'
                : 'bluetooth-disabled-symbolic';
            this._btToggleBtn.label.text = bt.powered ? 'Bluetooth' : 'BT Off';
            if (bt.powered)
                this._btToggleBtn.btn.add_style_class_name('active');
            else
                this._btToggleBtn.btn.remove_style_class_name('active');
        }
    }

    _createMediaCard(busName) {
        const card = new St.BoxLayout({
            style_class: 'island-media-card',
            vertical: false,
            width: MEDIA_CARD_WIDTH,
        });

        const launchBtn = new St.Button({
            style_class: 'island-media-launch-btn',
            can_focus: true,
            x_expand: true,
            reactive: Boolean(busName),
        });
        const launchBox = new St.BoxLayout({
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 10px;',
        });

        const art = new St.Bin({
            style_class: 'island-media-art',
            child: new St.Icon({ icon_name: 'audio-x-generic-symbolic', icon_size: 24 }),
        });

        const metaBox = new St.BoxLayout({
            style_class: 'island-media-meta',
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({
            style_class: 'island-media-title',
            text: 'No Media Playing',
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const artist = new St.Label({
            style_class: 'island-media-artist',
            text: 'Spotify or browser audio will appear here',
        });
        artist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        metaBox.add_child(title);
        metaBox.add_child(artist);

        launchBox.add_child(art);
        launchBox.add_child(metaBox);
        launchBtn.set_child(launchBox);
        if (busName) {
            launchBtn.connect('clicked', () => {
                this.collapse();
                this._services.activateMediaPlayer(busName);
            });
        }

        const makeCtrl = (iconName, onClick) => {
            const btn = new St.Button({
                style_class: 'island-header-action-btn',
                child: new St.Icon({ icon_name: iconName, icon_size: 15 }),
            });
            btn.connect('clicked', onClick);
            return btn;
        };

        const controls = new St.BoxLayout({
            style_class: 'island-media-controls',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const prevBtn = makeCtrl('media-skip-backward-symbolic', () => this._services.mediaPrevious(busName));
        const playBtn = makeCtrl('media-playback-start-symbolic', () => this._services.mediaPlayPause(busName));
        playBtn.add_style_class_name('island-play-btn');
        const nextBtn = makeCtrl('media-skip-forward-symbolic', () => this._services.mediaNext(busName));

        if (!busName) {
            prevBtn.reactive = false;
            playBtn.reactive = false;
            nextBtn.reactive = false;
            controls.opacity = 110;
        }

        controls.add_child(prevBtn);
        controls.add_child(playBtn);
        controls.add_child(nextBtn);

        card.add_child(launchBtn);
        card.add_child(controls);

        return { card, art, title, artist, playBtn, lastArtUrl: null };
    }

    _onMediaScroll(event) {
        const count = this._mediaOrder.length;
        if (count <= 1)
            return Clutter.EVENT_PROPAGATE;

        const now = GLib.get_monotonic_time();
        if (now - this._lastMediaScrollTime < 180000) // 180ms debounce per step
            return Clutter.EVENT_STOP;

        const dir = event.get_scroll_direction();
        let step = 0;
        if (dir === Clutter.ScrollDirection.RIGHT || dir === Clutter.ScrollDirection.DOWN)
            step = 1;
        else if (dir === Clutter.ScrollDirection.LEFT || dir === Clutter.ScrollDirection.UP)
            step = -1;
        else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const dominant = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
            if (dominant > 0.15) step = 1;
            else if (dominant < -0.15) step = -1;
        }

        if (step !== 0) {
            this._lastMediaScrollTime = now;
            this._setMediaIndex(this._mediaIndex + step, true);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _setMediaIndex(nextIdx, animate) {
        const maxIdx = Math.max(0, this._mediaOrder.length - 1);
        this._mediaIndex = Math.max(0, Math.min(maxIdx, nextIdx));
        const targetX = -this._mediaIndex * MEDIA_CARD_WIDTH;

        this._mediaTrack.remove_all_transitions();
        if (animate) {
            this._mediaTrack.ease({
                translation_x: targetX,
                duration: 220,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._mediaTrack.translation_x = targetX;
        }

        const dots = this._mediaDotsBox.get_children();
        dots.forEach((dot, i) => {
            if (i === this._mediaIndex)
                dot.add_style_class_name('active');
            else
                dot.remove_style_class_name('active');
        });
    }

    _syncMedia() {
        const media = this._services.getMediaInfo();
        this._miniMediaBox.visible = media.available && media.playing;
        if (media.available && media.playing) {
            const shortTitle = media.title.length > 18 ? `${media.title.slice(0, 17)}…` : media.title;
            this._miniMediaLabel.text = shortTitle;
        }

        const players = this._services.getMediaPlayers();
        const nextOrder = players.map(p => p.busName);
        const orderChanged =
            nextOrder.length !== this._mediaOrder.length ||
            nextOrder.some((b, i) => b !== this._mediaOrder[i]);

        if (orderChanged) {
            const prevActiveBus = this._mediaOrder[this._mediaIndex] || null;

            this._mediaTrack.get_children().forEach(ch => {
                if (ch !== this._placeholderMediaCard.card)
                    this._mediaTrack.remove_child(ch);
            });

            // Destroy cards for removed players
            for (const [bus, cardObj] of this._mediaCards.entries()) {
                if (!nextOrder.includes(bus)) {
                    cardObj.card.destroy();
                    this._mediaCards.delete(bus);
                }
            }

            if (nextOrder.length === 0) {
                this._placeholderMediaCard.card.visible = true;
            } else {
                this._placeholderMediaCard.card.visible = false;
                nextOrder.forEach((bus) => {
                    let cardObj = this._mediaCards.get(bus);
                    if (!cardObj) {
                        cardObj = this._createMediaCard(bus);
                        this._mediaCards.set(bus, cardObj);
                    }
                    this._mediaTrack.add_child(cardObj.card);
                });
            }

            this._mediaOrder = nextOrder;

            // Rebuild dot indicators
            this._mediaDotsBox.destroy_all_children();
            this._mediaDotsBox.visible = nextOrder.length > 1;
            nextOrder.forEach((_bus, idx) => {
                const dotBtn = new St.Button({
                    style_class: 'island-media-dot-btn',
                    can_focus: true,
                });
                dotBtn.connect('clicked', () => this._setMediaIndex(idx, true));
                this._mediaDotsBox.add_child(dotBtn);
            });

            const keptIdx = prevActiveBus ? nextOrder.indexOf(prevActiveBus) : -1;
            this._setMediaIndex(keptIdx >= 0 ? keptIdx : 0, false);
        }

        // Update each player's metadata & album art in-place
        players.forEach((p) => {
            const cardObj = this._mediaCards.get(p.busName);
            if (!cardObj)
                return;
            cardObj.title.text = p.title;
            cardObj.artist.text = p.artist;
            const playIcon = cardObj.playBtn.get_child();
            if (playIcon)
                playIcon.icon_name = p.playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            if (p.artUrl !== cardObj.lastArtUrl) {
                cardObj.lastArtUrl = p.artUrl;
                this._updateAlbumArt(cardObj.art, p.artUrl);
            }
        });

        this._reposition();
    }

    _updateAlbumArt(artBin, artUrl) {
        if (!artUrl || (!artUrl.startsWith('file://') && !artUrl.startsWith('https://') && !artUrl.startsWith('http://'))) {
            artBin.set_child(new St.Icon({
                icon_name: 'audio-x-generic-symbolic',
                icon_size: 24,
            }));
            return;
        }
        try {
            const file = Gio.File.new_for_uri(artUrl);
            const textureCache = St.TextureCache.get_default();
            const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            const actor = textureCache.load_file_async(file, 44, 44, scaleFactor, 1);
            actor.style = 'border-radius: 10px;';
            artBin.set_child(actor);
        } catch (_e) {
            artBin.set_child(new St.Icon({
                icon_name: 'audio-x-generic-symbolic',
                icon_size: 24,
            }));
        }
    }

    _getAnimSpec() {
        const t = this._themeManager ? this._themeManager.getTheme() : { bounce: true, bounceMode: 'back', animDuration: 320 };
        const duration = t.animDuration || 320;
        let mode = Clutter.AnimationMode.EASE_OUT_CUBIC;
        if (t.bounce) {
            mode = t.bounceMode === 'bounce'
                ? Clutter.AnimationMode.EASE_OUT_BOUNCE
                : Clutter.AnimationMode.EASE_OUT_BACK;
        }
        return { duration, mode };
    }

    _getCollapsedDimensions() {
        const [, natRowW] = this._collapsedRow.get_preferred_width(-1);
        const [, natRowH] = this._collapsedRow.get_preferred_height(-1);
        const targetW = Math.min(Math.max(natRowW + 28, 240), COLLAPSED_MAX_WIDTH);
        const targetH = Math.max(natRowH + 10, 34);
        return [targetW, targetH];
    }

    expand() {
        if (this._expanded || this._destroyed)
            return;
        this._expanded = true;
        this._animating = true;

        const [fallbackW, fallbackH] = this._getCollapsedDimensions();
        const startW = this._island.width > 0 ? this._island.width : fallbackW;
        const startH = this._island.height > 0 ? this._island.height : fallbackH;

        this._island.add_style_class_name('expanded');
        this._expandedBody.visible = true;
        this._expandedBody.opacity = 0;
        this._applyTheme();

        const [, targetH] = this._island.get_preferred_height(EXPANDED_WIDTH);
        const { duration, mode } = this._getAnimSpec();

        this._island.remove_all_transitions();
        this._island.set_size(startW, startH);
        this._island.ease({
            width: EXPANDED_WIDTH,
            height: targetH,
            duration,
            mode,
            onComplete: () => {
                this._animating = false;
                if (this._expanded && !this._destroyed)
                    this._island.set_height(-1);
            },
        });

        this._expandedBody.remove_all_transitions();
        this._expandedBody.ease({
            opacity: 255,
            duration: Math.max(120, Math.round(duration * 0.7)),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        this._reposition();
        this._installOutsideDismiss();
    }

    collapse() {
        if (!this._expanded || this._destroyed)
            return;
        this._expanded = false;
        this._animating = true;
        this._removeOutsideDismiss();

        const startW = this._island.width > 0 ? this._island.width : EXPANDED_WIDTH;
        const startH = this._island.height > 0 ? this._island.height : 260;
        const [targetW, targetH] = this._getCollapsedDimensions();
        const { duration, mode } = this._getAnimSpec();

        this._expandedBody.remove_all_transitions();
        this._expandedBody.ease({
            opacity: 0,
            duration: Math.min(110, Math.round(duration * 0.38)),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._expanded && !this._destroyed)
                    this._expandedBody.visible = false;
            },
        });

        this._island.remove_all_transitions();
        this._island.set_size(startW, startH);
        this._island.ease({
            width: targetW,
            height: targetH,
            duration,
            mode,
            onComplete: () => {
                this._animating = false;
                if (!this._expanded && !this._destroyed) {
                    this._expandedBody.visible = false;
                    this._setThemeMode(false);
                    this._island.remove_style_class_name('expanded');
                    this._island.set_size(-1, -1);
                    this._applyTheme();
                    this._reposition();
                    this._chrome.queue_relayout();
                    global.stage.queue_redraw();
                }
            },
        });
    }

    _isPointInsideIsland(px, py) {
        if (!this._island)
            return false;
        const [ix, iy] = this._island.get_transformed_position();
        const [iw, ih] = this._island.get_transformed_size();
        return px >= ix && px <= ix + iw && py >= iy && py <= iy + ih;
    }

    _isScreenshotUiOpen() {
        return Boolean(
            Main.screenshotUI &&
            (Main.screenshotUI.visible || Main.screenshotUI._openingCoroutineInProgress)
        );
    }

    _installOutsideDismiss() {
        this._removeOutsideDismiss();

        // 1. Non-blocking Shell stage click detection (e.g. clicking dock / overview)
        this._stageCaptureId = global.stage.connect('captured-event', (_actor, event) => {
            if (!this._expanded || this._isScreenshotUiOpen())
                return Clutter.EVENT_PROPAGATE;

            const type = event.type();
            if (type === Clutter.EventType.KEY_PRESS &&
                event.get_key_symbol() === Clutter.KEY_Escape) {
                this.collapse();
                return Clutter.EVENT_PROPAGATE;
            }

            if (type === Clutter.EventType.BUTTON_PRESS) {
                const [ex, ey] = event.get_coords();
                if (!this._isPointInsideIsland(ex, ey))
                    this.collapse();
            }

            return Clutter.EVENT_PROPAGATE;
        });

        // 2. Collapse if user switches focus to another window
        this._focusWindowSignalId = global.display.connect('notify::focus-window', () => {
            if (this._expanded && !this._isScreenshotUiOpen())
                this.collapse();
        });

        // 3. Non-blocking X11 pointer poll while expanded to detect clicks in client windows
        //    without grabbing input or blocking clicks/shortcuts.
        const [, , initialMods] = global.get_pointer();
        const btnMask = Clutter.ModifierType.BUTTON1_MASK |
            Clutter.ModifierType.BUTTON2_MASK |
            Clutter.ModifierType.BUTTON3_MASK;
        this._prevButtonsPressed = Boolean(initialMods & btnMask);

        this._pointerPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 45, () => {
            if (!this._expanded || this._destroyed) {
                this._pointerPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._isScreenshotUiOpen())
                return GLib.SOURCE_CONTINUE;

            const [px, py, mods] = global.get_pointer();
            const pressed = Boolean(mods & btnMask);
            if (pressed && !this._prevButtonsPressed && !this._isPointInsideIsland(px, py)) {
                this.collapse();
                this._pointerPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._prevButtonsPressed = pressed;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _removeOutsideDismiss() {
        if (this._stageCaptureId) {
            global.stage.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }
        if (this._focusWindowSignalId) {
            global.display.disconnect(this._focusWindowSignalId);
            this._focusWindowSignalId = 0;
        }
        if (this._pointerPollId) {
            GLib.source_remove(this._pointerPollId);
            this._pointerPollId = 0;
        }
        this._prevButtonsPressed = false;
    }

    _reposition() {
        if (this._destroyed || !this._chrome)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        if (!this._expanded && !this._animating) {
            const [targetW] = this._getCollapsedDimensions();
            this._island.set_width(targetW);
        }

        const x = monitor.x + Math.round((monitor.width - EXPANDED_WIDTH) / 2);
        const y = monitor.y + TOP_MARGIN;
        this._chrome.set_position(x, y);
    }

    destroy() {
        this._destroyed = true;
        this._removeOutsideDismiss();

        if (this._monitorSignalId) {
            Main.layoutManager.disconnect(this._monitorSignalId);
            this._monitorSignalId = 0;
        }

        this._serviceSignals.forEach(id => this._services.disconnect(id));
        this._serviceSignals = [];

        if (this._themeManager && this._themeSignalId) {
            this._themeManager.disconnect(this._themeSignalId);
            this._themeSignalId = 0;
        }

        if (Main.screenshotUI && this._screencastSignalId) {
            Main.screenshotUI.disconnect(this._screencastSignalId);
            this._screencastSignalId = 0;
        }

        const dateMenu = Main.panel.statusArea.dateMenu;
        if (dateMenu && dateMenu._indicator && this._notifSignalId) {
            dateMenu._indicator.disconnect(this._notifSignalId);
            this._notifSignalId = 0;
        }
        if (this._origDateMenuSource && dateMenu && dateMenu.menu) {
            dateMenu.menu.sourceActor = this._origDateMenuSource;
            if (dateMenu.menu._boxPointer)
                dateMenu.menu._boxPointer.setPosition(this._origDateMenuSource, 0.5);
            this._origDateMenuSource = null;
        }

        if (this._recTimerId) {
            GLib.source_remove(this._recTimerId);
            this._recTimerId = 0;
        }

        if (this._chrome) {
            Main.layoutManager.removeChrome(this._chrome);
            this._chrome.destroy();
            this._chrome = null;
        }

        this._restoreDefaultTopBar();
    }
};
