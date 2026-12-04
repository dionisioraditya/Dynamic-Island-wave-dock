'use strict';

const { Clutter, Cogl, GdkPixbuf, Gio, GLib, Gtk, Meta, Pango, St, Shell } = imports.gi;
const Main = imports.ui.main;
const Slider = imports.ui.slider;
const SystemActions = imports.misc.systemActions;
const Me = imports.misc.extensionUtils.getCurrentExtension();
const {
    ASPECT_RATIOS,
    DECOR_POSITIONS,
    THEME_PRESETS,
    getDecorationDimensions,
    hslToRgb,
    hexToHsl,
    renderDecorationCrop,
} = Me.imports.theme;

const COLLAPSED_MAX_WIDTH = 400;
const EXPANDED_WIDTH = 420;
const CALENDAR_WIDTH = 660;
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
        this._viewMode = 'main'; // 'main' | 'theme' | 'calendar'
        this._themeEditorTab = 'theme'; // 'theme' | 'decor'
        this._calMonthDate = new Date();
        this._calSelectedDate = new Date();
        this._activeColorSlot = 'color1';
        this._activeDecorId = null;
        this._decorActors = new Map();
        this._decorPixbufCache = new Map();
        this._decorCropDebounceId = 0;
        this._pickingDecorationFile = false;
        this._cropDrag = null;
        this._cropStageCaptureId = 0;
        this._updatingThemeUI = false;
        this._editingHex = false;
        this._hexModalGrab = null;
        this._updatingNotifUI = false;
        this._destroyed = false;
        this._serviceSignals = [];
        this._themeSignalId = 0;
        this._screencastSignalId = 0;
        this._notifSignalId = 0;
        this._recTimerId = 0;
        this._recStartTime = 0;
        this._stageCaptureId = 0;
        this._focusWindowSignalId = 0;
        this._pointerPollId = 0;
        this._prevButtonsPressed = false;
        this._monitorSignalId = 0;
        this._panelBoxShowId = 0;
        this._panelShowId = 0;
        this._fullscreenBlocked = false;
        this._islandAutoHidden = false;
        this._autoHideTimerId = 0;
        this._fsCheckTimerId = 0;
        this._fsSignalIds = [];
        this._updatingSliders = false;
        this._acctUserPath = null;
        this._acctDbusSubId = 0;
        this._profileIconFile = '';
        this._profileRealName = '';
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
            width: CALENDAR_WIDTH,
            x_expand: false,
            y_expand: false,
        });

        // Top-flush hover wrapper so slamming pointer to y=0 keeps island open
        this._islandHoverZone = new St.Bin({
            style_class: 'island-hover-zone',
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
        });

        this._islandStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
        });

        this._blurActor = new St.Widget({
            name: 'liquidIslandBlur',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
        });
        this._blurEffect = new Shell.BlurEffect({
            brightness: 1.0,
            sigma: 20,
            mode: Shell.BlurMode.BACKGROUND,
        });
        this._blurActor.add_effect(this._blurEffect);

        // Main morphing pill/card container
        this._island = new St.BoxLayout({
            style_class: 'liquid-island-pill',
            vertical: true,
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
            x_align: Clutter.ActorAlign.CENTER,
        });

        const syncBlurGeom = () => {
            if (!this._blurActor || !this._island)
                return;
            const inset = this._expanded ? 6 : 5;
            const w = Math.max(1, Math.round(this._island.width) - inset * 2);
            const h = Math.max(1, Math.round(this._island.height) - inset * 2);
            this._blurActor.set_size(w, h);
            this._blurActor.translation_y = this._island.translation_y + inset;
            this._blurActor.opacity = this._island.opacity;
        };
        this._island.connect('notify::width', syncBlurGeom);
        this._island.connect('notify::height', syncBlurGeom);
        this._island.connect('notify::translation-y', syncBlurGeom);
        this._island.connect('notify::opacity', syncBlurGeom);
        this._island.connect('notify::allocation', () => this._syncDecorPositions());
        this._island.connect('notify::translation-y', () => this._syncDecorPositions());

        this._island.connect('notify::hover', () => {
            if (!this._expanded)
                this._applyTheme();
        });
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

        this._thinBar = new St.Bin({
            style_class: 'island-thin-bar',
            reactive: true,
            track_hover: true,
            visible: false,
            opacity: 0,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            child: new St.Widget({
                style_class: 'island-thin-line',
            }),
        });
        this._thinBar.connect('notify::hover', () => {
            if (this._thinBar.hover)
                this._revealFromAutoHide();
        });

        this._buildCollapsedRow();
        this._buildExpandedBody();

        this._island.add_child(this._collapsedRow);
        this._island.add_child(this._expandedBody);

        this._islandStack.add_child(this._blurActor);
        this._islandStack.add_child(this._island);
        this._islandHoverZone.set_child(this._islandStack);
        this._chrome.add_child(this._thinBar);
        this._chrome.add_child(this._islandHoverZone);
        Main.layoutManager.addChrome(this._chrome, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        this._decorLayer = new St.Widget({
            name: 'liquidIslandDecorLayer',
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
            clip_to_allocation: false,
            visible: false,
            opacity: 0,
        });
        Main.layoutManager.addChrome(this._decorLayer, {
            affectsStruts: false,
            trackFullscreen: false,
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
        this._clockLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._dateDotLabel = new St.Label({
            style_class: 'island-date-label',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dateDotLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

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
        this._recPillLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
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
        this._expDateBtn.connect('clicked', () => {
            this._setViewMode(this._viewMode === 'calendar' ? 'main' : 'calendar');
        });

        const makeHeaderIconBtn = (iconName, onClick) => {
            const btn = new St.Button({
                style_class: 'island-header-action-btn',
                child: new St.Icon({ icon_name: iconName, icon_size: 15 }),
            });
            btn.connect('clicked', onClick);
            return btn;
        };

        this._notifBtn = makeHeaderIconBtn('preferences-system-notifications-symbolic', () => {
            this._setViewMode(this._viewMode === 'calendar' ? 'main' : 'calendar');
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
        this._powerBtn = makeHeaderIconBtn('system-shutdown-symbolic', () => {
            this._setViewMode(this._viewMode === 'power' ? 'main' : 'power');
        });
        this._editThemeBtn = makeHeaderIconBtn('document-edit-symbolic', () => {
            this._setViewMode(this._viewMode === 'theme' ? 'main' : 'theme');
        });

        headerRow.add_child(this._expDateBtn);
        headerRow.add_child(this._notifBtn);
        headerRow.add_child(overviewBtn);
        headerRow.add_child(settingsBtn);
        headerRow.add_child(this._powerBtn);
        headerRow.add_child(this._editThemeBtn);

        this._mainView = new St.BoxLayout({
            style_class: 'island-subview',
            vertical: true,
        });

        // 1. Hero Row: User Profile Card (left) + Vertical Quick Toggles (right)
        const profileTogglesRow = new St.BoxLayout({
            style_class: 'island-profile-toggles-row',
            vertical: false,
        });

        this._profileBtn = new St.Button({
            style_class: 'island-profile-card',
            can_focus: true,
            y_expand: true,
        });
        const profileBox = new St.BoxLayout({
            style_class: 'island-profile-inner',
            vertical: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._profileAvatar = new St.Bin({
            style_class: 'island-profile-avatar',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._profileInitialLabel = new St.Label({
            style_class: 'island-profile-initial',
            text: (GLib.get_user_name() || 'U').slice(0, 1).toUpperCase(),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._profileAvatar.set_child(this._profileInitialLabel);

        this._profileNameLabel = new St.Label({
            style_class: 'island-profile-name',
            text: GLib.get_user_name() || 'User',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._profileNameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        profileBox.add_child(this._profileAvatar);
        profileBox.add_child(this._profileNameLabel);
        this._profileBtn.set_child(profileBox);
        this._profileBtn.connect('clicked', () => {
            this.collapse();
            try {
                Gio.Subprocess.new(['gnome-control-center', 'user-accounts'], Gio.SubprocessFlags.NONE);
            } catch (_e) {
                const app = Shell.AppSystem.get_default().lookup_app('gnome-control-center.desktop');
                if (app) app.activate();
            }
        });

        const togglesCol = new St.BoxLayout({
            style_class: 'island-toggles-col',
            vertical: true,
            x_expand: true,
            y_expand: true,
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
        this._wifiToggleBtn.btn.y_expand = true;
        this._btToggleBtn.btn.y_expand = true;
        this._muteToggleBtn.btn.y_expand = true;

        togglesCol.add_child(this._wifiToggleBtn.btn);
        togglesCol.add_child(this._btToggleBtn.btn);
        togglesCol.add_child(this._muteToggleBtn.btn);

        profileTogglesRow.add_child(this._profileBtn);
        profileTogglesRow.add_child(togglesCol);

        // 2. Screen Recording Banner (visible in expanded view while recording)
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

        // 3. Dynamic Horizontal Scrollable Media Player Carousel (shown only when players active)
        this._mediaSection = new St.BoxLayout({
            style_class: 'island-media-section',
            vertical: true,
            visible: false,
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

        this._mainView.add_child(profileTogglesRow);
        this._mainView.add_child(this._recBanner);
        this._mainView.add_child(this._mediaSection);
        this._mainView.add_child(slidersBox);

        this._initUserProfile();

        this._buildThemeView();
        this._buildCalendarView();
        this._buildPowerView();

        this._expandedBody.add_child(headerRow);
        this._expandedBody.add_child(this._mainView);
        this._expandedBody.add_child(this._themeView);
        this._expandedBody.add_child(this._calendarView);
        this._expandedBody.add_child(this._powerView);
    }

    _buildPowerView() {
        this._powerView = new St.BoxLayout({
            style_class: 'island-power-list',
            vertical: true,
            visible: false,
        });

        const makePowerRow = (iconName, labelText, extraClass, actionFn) => {
            const btn = new St.Button({
                style_class: `island-power-row ${extraClass || ''}`,
                x_expand: true,
                can_focus: true,
            });
            const box = new St.BoxLayout({
                vertical: false,
                y_align: Clutter.ActorAlign.CENTER,
                style: 'spacing: 10px;',
            });
            box.add_child(new St.Icon({ icon_name: iconName, icon_size: 16 }));
            box.add_child(new St.Label({
                text: labelText,
                style_class: 'island-power-label',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            box.add_child(new St.Icon({
                icon_name: 'go-next-symbolic',
                icon_size: 13,
                style_class: 'island-power-chevron',
            }));
            btn.set_child(box);
            btn.connect('clicked', () => {
                this.collapse();
                actionFn();
            });
            return btn;
        };

        this._powerView.add_child(makePowerRow('system-lock-screen-symbolic', 'Lock Screen', '', () => {
            SystemActions.getDefault().activateLockScreen();
        }));
        this._powerView.add_child(makePowerRow('media-playback-pause-symbolic', 'Suspend', '', () => {
            SystemActions.getDefault().activateSuspend();
        }));
        this._powerView.add_child(makePowerRow('system-log-out-symbolic', 'Log Out', '', () => {
            SystemActions.getDefault().activateLogout();
        }));
        this._powerView.add_child(makePowerRow('system-reboot-symbolic', 'Restart', 'warn', () => {
            SystemActions.getDefault().activateRestart();
        }));
        this._powerView.add_child(makePowerRow('system-shutdown-symbolic', 'Power Off', 'danger', () => {
            SystemActions.getDefault().activatePowerOff();
        }));
    }

    _buildCalendarView() {
        this._calendarView = new St.BoxLayout({
            style_class: 'island-cal-view',
            vertical: false,
            visible: false,
        });

        // Left Column: Notifications list + Do Not Disturb + Clear
        const leftCol = new St.BoxLayout({
            style_class: 'island-cal-left',
            vertical: true,
            x_expand: true,
        });

        const notifScroll = new St.ScrollView({
            style_class: 'island-notif-scroll',
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            y_expand: true,
        });
        this._notifListBox = new St.BoxLayout({
            style_class: 'island-notif-list',
            vertical: true,
        });
        notifScroll.add_actor(this._notifListBox);

        const notifFooter = new St.BoxLayout({
            style_class: 'island-notif-footer',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const dndLabel = new St.Label({
            style_class: 'theme-section-label',
            text: 'Do Not Disturb',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dndSwitch = this._createSlideSwitch(false, (state) => {
            if (!this._updatingNotifUI)
                this._services.setDoNotDisturb(state);
        });
        const footerSpacer = new St.Widget({ x_expand: true });
        this._clearNotifsBtn = new St.Button({
            style_class: 'theme-reset-btn',
            label: 'Clear',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._clearNotifsBtn.connect('clicked', () => {
            this._services.clearAllNotifications();
        });

        notifFooter.add_child(dndLabel);
        notifFooter.add_child(this._dndSwitch.btn);
        notifFooter.add_child(footerSpacer);
        notifFooter.add_child(this._clearNotifsBtn);

        leftCol.add_child(notifScroll);
        leftCol.add_child(notifFooter);

        // Vertical Divider
        const divider = new St.Widget({
            style_class: 'island-cal-divider',
            y_expand: true,
        });

        // Right Column: Monthly Calendar Grid + Events
        const rightCol = new St.BoxLayout({
            style_class: 'island-cal-right',
            vertical: true,
        });

        const navRow = new St.BoxLayout({
            style_class: 'island-cal-nav',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const prevMonthBtn = new St.Button({
            style_class: 'island-cal-nav-btn',
            child: new St.Icon({ icon_name: 'go-previous-symbolic', icon_size: 14 }),
        });
        prevMonthBtn.connect('clicked', () => this._shiftCalendarMonth(-1));

        this._calMonthBtn = new St.Button({
            style_class: 'island-cal-month-btn',
            x_expand: true,
            can_focus: true,
        });
        this._calMonthLabel = new St.Label({
            style_class: 'island-cal-month-label',
            text: 'December 2026',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._calMonthBtn.set_child(this._calMonthLabel);
        this._calMonthBtn.connect('clicked', () => {
            this._calMonthDate = new Date();
            this._calSelectedDate = new Date();
            this._syncCalendarGrid();
        });

        const nextMonthBtn = new St.Button({
            style_class: 'island-cal-nav-btn',
            child: new St.Icon({ icon_name: 'go-next-symbolic', icon_size: 14 }),
        });
        nextMonthBtn.connect('clicked', () => this._shiftCalendarMonth(1));

        navRow.add_child(prevMonthBtn);
        navRow.add_child(this._calMonthBtn);
        navRow.add_child(nextMonthBtn);

        // Weekday headers
        const weekdayRow = new St.BoxLayout({
            style_class: 'island-cal-weekdays',
            vertical: false,
        });
        ['S', 'M', 'T', 'W', 'T', 'F', 'S'].forEach((d) => {
            weekdayRow.add_child(new St.Label({
                style_class: 'island-cal-weekday-lbl',
                text: d,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
            }));
        });

        // 6x7 day grid
        this._calGridBox = new St.BoxLayout({
            style_class: 'island-cal-grid',
            vertical: true,
        });
        this._calDayCells = [];
        for (let row = 0; row < 6; row++) {
            const rowBox = new St.BoxLayout({
                style_class: 'island-cal-week-row',
                vertical: false,
            });
            for (let col = 0; col < 7; col++) {
                const btn = new St.Button({
                    style_class: 'island-cal-day-btn',
                    x_expand: true,
                    can_focus: true,
                });
                const inner = new St.BoxLayout({
                    vertical: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    x_align: Clutter.ActorAlign.CENTER,
                });
                const numLbl = new St.Label({
                    style_class: 'island-cal-day-num',
                    text: '01',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                const evDot = new St.Widget({
                    style_class: 'island-cal-event-dot',
                    x_align: Clutter.ActorAlign.CENTER,
                    visible: false,
                });
                inner.add_child(numLbl);
                inner.add_child(evDot);
                btn.set_child(inner);
                rowBox.add_child(btn);
                const cell = { btn, numLbl, evDot, dateObj: null };
                btn.connect('clicked', () => {
                    if (cell.dateObj) {
                        this._calSelectedDate = new Date(cell.dateObj.getTime());
                        if (cell.dateObj.getMonth() !== this._calMonthDate.getMonth() ||
                            cell.dateObj.getFullYear() !== this._calMonthDate.getFullYear()) {
                            this._calMonthDate = new Date(cell.dateObj.getFullYear(), cell.dateObj.getMonth(), 1);
                        }
                        this._syncCalendarGrid();
                    }
                });
                this._calDayCells.push(cell);
            }
            this._calGridBox.add_child(rowBox);
        }

        // Events Box for selected day
        this._calEventsBox = new St.BoxLayout({
            style_class: 'island-cal-events-box',
            vertical: true,
        });
        this._calEventsHeader = new St.Label({
            style_class: 'island-cal-events-header',
            text: 'Today',
        });
        this._calEventsList = new St.BoxLayout({
            style_class: 'island-cal-events-list',
            vertical: true,
        });
        this._calEventsBox.add_child(this._calEventsHeader);
        this._calEventsBox.add_child(this._calEventsList);

        rightCol.add_child(navRow);
        rightCol.add_child(weekdayRow);
        rightCol.add_child(this._calGridBox);
        rightCol.add_child(this._calEventsBox);

        this._calendarView.add_child(leftCol);
        this._calendarView.add_child(divider);
        this._calendarView.add_child(rightCol);
    }

    _buildThemeView() {
        this._themeView = new St.BoxLayout({
            style_class: 'island-subview',
            vertical: true,
            visible: false,
        });

        // Top sub-tabs inside Editor: [Theme] [Decorations] + Reset
        const editorTabRow = new St.BoxLayout({
            style_class: 'theme-mode-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._themeTabBtn = new St.Button({
            style_class: 'theme-slot-btn',
            label: 'Theme',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._themeTabBtn.connect('clicked', () => {
            this._setThemeEditorTab('theme');
        });

        this._decorTabBtn = new St.Button({
            style_class: 'theme-slot-btn',
            label: 'Decorations',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._decorTabBtn.connect('clicked', () => {
            this._setThemeEditorTab('decor');
        });

        const tabSpacer = new St.Widget({ x_expand: true });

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
        this._themeResetBtn = resetBtn;

        editorTabRow.add_child(this._themeTabBtn);
        editorTabRow.add_child(this._decorTabBtn);
        editorTabRow.add_child(tabSpacer);
        editorTabRow.add_child(resetBtn);

        this._themeTabBody = new St.BoxLayout({
            style_class: 'island-subview',
            vertical: true,
        });

        // Row 1: Gradient slide switch + Top/Bottom/Font slot selector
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
            if (!state && this._activeColorSlot === 'color2')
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
        this._fontSlotBtn = this._createSlotButton('Font', 'fontColor');
        this._slotBox.add_child(this._slot1Btn.btn);
        this._slotBox.add_child(this._slot2Btn.btn);
        this._slotBox.add_child(this._fontSlotBtn.btn);

        modeRow.add_child(gradLabel);
        modeRow.add_child(this._gradientSwitch.btn);
        modeRow.add_child(this._slotBox);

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

        this._hexEntry = new St.Entry({
            style_class: 'theme-hex-entry',
            text: '#FFFFFF',
            can_focus: true,
            hint_text: '#RRGGBB',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hexEntry.connect('button-press-event', () => {
            this._grabHexFocus();
            return Clutter.EVENT_PROPAGATE;
        });
        this._hexEntry.clutter_text.connect('text-changed', () => {
            if (this._updatingThemeUI)
                return;
            const raw = this._hexEntry.text.trim();
            if (!/^#?[0-9a-fA-F]{6}$/.test(raw))
                return;
            const hsl = hexToHsl(raw);
            if (!hsl)
                return;
            this._editingHex = true;
            try {
                this._themeManager.updateTheme({ [this._activeColorSlot]: hsl });
                this._syncThemeEditor();
            } finally {
                this._editingHex = false;
            }
        });
        this._hexEntry.clutter_text.connect('activate', () => {
            const hsl = hexToHsl(this._hexEntry.text);
            if (hsl) {
                this._themeManager.updateTheme({ [this._activeColorSlot]: hsl });
            }
            this._editingHex = false;
            this._syncThemeEditor();
            this._releaseHexFocus();
        });
        this._hexEntry.clutter_text.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._editingHex = false;
                this._syncThemeEditor();
                this._releaseHexFocus();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        swatchesRow.add_child(swatchesBox);
        swatchesRow.add_child(this._hexEntry);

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

        this._blurSlider = this._createLabeledSlider('Blur', (val) => {
            if (this._updatingThemeUI)
                return;
            const sigma = Math.round(val * 60);
            this._blurSlider.valLabel.text = `${sigma}px`;
            this._themeManager.updateTheme({ blur: sigma });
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
        themeSlidersBox.add_child(this._blurSlider.row);
        themeSlidersBox.add_child(this._hueSlider.row);
        themeSlidersBox.add_child(this._satSlider.row);
        themeSlidersBox.add_child(this._lightSlider.row);
        themeSlidersBox.add_child(this._speedSlider.row);

        this._themeTabBody.add_child(modeRow);
        this._themeTabBody.add_child(animRow);
        this._themeTabBody.add_child(swatchesRow);
        this._themeTabBody.add_child(themeSlidersBox);

        this._buildDecorTabBody();

        this._themeView.add_child(editorTabRow);
        this._themeView.add_child(this._themeTabBody);
        this._themeView.add_child(this._decorTabBody);
    }

    _buildDecorTabBody() {
        this._decorTabBody = new St.BoxLayout({
            style_class: 'island-subview',
            vertical: true,
            visible: false,
        });

        // Row 1: Decoration list chips + [+ Add] + [Delete]
        const listRow = new St.BoxLayout({
            style_class: 'theme-mode-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._decorChipsBox = new St.BoxLayout({
            style_class: 'theme-slot-box',
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._addDecorBtn = new St.Button({
            style_class: 'theme-reset-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const addBox = new St.BoxLayout({ vertical: false, y_align: Clutter.ActorAlign.CENTER, style: 'spacing: 4px;' });
        addBox.add_child(new St.Icon({ icon_name: 'list-add-symbolic', icon_size: 13 }));
        addBox.add_child(new St.Label({ text: 'Add Picture', y_align: Clutter.ActorAlign.CENTER }));
        this._addDecorBtn.set_child(addBox);
        this._addDecorBtn.connect('clicked', () => this._pickDecorationPicture());

        this._delDecorBtn = new St.Button({
            style_class: 'decor-del-btn',
            can_focus: true,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({ icon_name: 'user-trash-symbolic', icon_size: 14 }),
        });
        this._delDecorBtn.connect('clicked', () => this._deleteActiveDecoration());

        listRow.add_child(this._decorChipsBox);
        listRow.add_child(this._delDecorBtn);
        listRow.add_child(this._addDecorBtn);

        this._decorEmptyLabel = new St.Label({
            style_class: 'decor-empty-label',
            text: 'No picture decorations yet. Click "Add Picture" to add one.',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._decorEmptyLabel.clutter_text.line_wrap = true;

        this._decorEditorBox = new St.BoxLayout({
            style_class: 'island-subview',
            vertical: true,
            visible: false,
        });

        // Crop Tray + Interactive Drag Viewport
        const cropTray = new St.Bin({
            style_class: 'decor-crop-tray',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const cropStack = new St.BoxLayout({
            vertical: true,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 4px;',
        });
        this._cropFrame = new St.Widget({
            style_class: 'decor-crop-frame',
            layout_manager: new Clutter.FixedLayout(),
            clip_to_allocation: true,
            reactive: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._cropImgActor = new St.Widget({
            reactive: false,
        });
        this._cropImgContent = new Clutter.Image();
        this._cropImgActor.set_content(this._cropImgContent);
        this._cropFrame.add_child(this._cropImgActor);

        this._cropHintLabel = new St.Label({
            style_class: 'decor-crop-hint',
            text: 'Drag image inside frame to crop',
            x_align: Clutter.ActorAlign.CENTER,
        });
        cropStack.add_child(this._cropFrame);
        cropStack.add_child(this._cropHintLabel);
        cropTray.set_child(cropStack);

        this._cropFrame.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            const dec = this._getActiveDecoration();
            if (!dec)
                return Clutter.EVENT_PROPAGATE;
            const [sx, sy] = event.get_coords();
            this._cropDrag = {
                startX: sx,
                startY: sy,
                startPanX: dec.panX,
                startPanY: dec.panY,
            };
            this._installCropStageDrag();
            return Clutter.EVENT_STOP;
        });

        // Aspect Ratio Presets Row
        const ratioRow = new St.BoxLayout({
            style_class: 'theme-mode-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ratioRow.add_child(new St.Label({
            style_class: 'theme-slider-name',
            text: 'Ratio',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const ratioBtnsBox = new St.BoxLayout({
            style_class: 'theme-slot-box',
            vertical: false,
            x_expand: true,
        });
        this._ratioBtns = {};
        ASPECT_RATIOS.forEach((r) => {
            const btn = new St.Button({
                style_class: 'theme-slot-btn',
                label: r,
                can_focus: true,
            });
            btn.connect('clicked', () => {
                this._updateActiveDecoration({ ratio: r }, true);
            });
            ratioBtnsBox.add_child(btn);
            this._ratioBtns[r] = btn;
        });
        ratioRow.add_child(ratioBtnsBox);

        // Position Presets Row (Left / Right / Bottom)
        const posRow = new St.BoxLayout({
            style_class: 'theme-mode-row',
            vertical: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        posRow.add_child(new St.Label({
            style_class: 'theme-slider-name',
            text: 'Position',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const posBtnsBox = new St.BoxLayout({
            style_class: 'theme-slot-box',
            vertical: false,
            x_expand: true,
        });
        this._posBtns = {};
        const posLabels = { left: 'Left', right: 'Right', bottom: 'Bottom' };
        DECOR_POSITIONS.forEach((pos) => {
            const btn = new St.Button({
                style_class: 'theme-slot-btn',
                label: posLabels[pos],
                can_focus: true,
            });
            btn.connect('clicked', () => {
                this._updateActiveDecoration({ position: pos }, false);
            });
            posBtnsBox.add_child(btn);
            this._posBtns[pos] = btn;
        });
        posRow.add_child(posBtnsBox);

        // Decoration Sliders (Zoom, Size, Radius, Opacity, Offset)
        const decorSlidersBox = new St.BoxLayout({
            style_class: 'island-sliders-box',
            vertical: true,
        });

        this._decorZoomSlider = this._createLabeledSlider('Zoom', (val) => {
            if (this._updatingThemeUI)
                return;
            const zoom = Number((1.0 + val * 2.0).toFixed(2));
            this._decorZoomSlider.valLabel.text = `${zoom.toFixed(1)}x`;
            this._updateActiveDecoration({ zoom }, false, true);
        });
        this._decorSizeSlider = this._createLabeledSlider('Size', (val) => {
            if (this._updatingThemeUI)
                return;
            const size = Math.round(48 + val * 452);
            this._decorSizeSlider.valLabel.text = `${size}px`;
            this._updateActiveDecoration({ size }, false, true);
        });
        this._decorRadiusSlider = this._createLabeledSlider('Radius', (val) => {
            if (this._updatingThemeUI)
                return;
            const radius = Math.round(val * 90);
            this._decorRadiusSlider.valLabel.text = `${radius}px`;
            this._updateActiveDecoration({ radius }, false, false);
        });
        this._decorOpacitySlider = this._createLabeledSlider('Opacity', (val) => {
            if (this._updatingThemeUI)
                return;
            const opacity = Number((0.20 + val * 0.80).toFixed(2));
            this._decorOpacitySlider.valLabel.text = `${Math.round(opacity * 100)}%`;
            this._updateActiveDecoration({ opacity }, false, false);
        });
        this._decorOffsetXSlider = this._createLabeledSlider('Offset X', (val) => {
            if (this._updatingThemeUI)
                return;
            let offsetX = Math.round(-240 + val * 480);
            if (Math.abs(offsetX) <= 6)
                offsetX = 0;
            this._decorOffsetXSlider.valLabel.text = `${offsetX > 0 ? '+' : ''}${offsetX}`;
            this._updateActiveDecoration({ offsetX }, false, false);
        });
        this._decorOffsetYSlider = this._createLabeledSlider('Offset Y', (val) => {
            if (this._updatingThemeUI)
                return;
            let offsetY = Math.round(-240 + val * 480);
            if (Math.abs(offsetY) <= 6)
                offsetY = 0;
            this._decorOffsetYSlider.valLabel.text = `${offsetY > 0 ? '+' : ''}${offsetY}`;
            this._updateActiveDecoration({ offsetY }, false, false);
        });

        decorSlidersBox.add_child(this._decorZoomSlider.row);
        decorSlidersBox.add_child(this._decorSizeSlider.row);
        decorSlidersBox.add_child(this._decorRadiusSlider.row);
        decorSlidersBox.add_child(this._decorOpacitySlider.row);
        decorSlidersBox.add_child(this._decorOffsetXSlider.row);
        decorSlidersBox.add_child(this._decorOffsetYSlider.row);

        this._decorEditorBox.add_child(cropTray);
        this._decorEditorBox.add_child(ratioRow);
        this._decorEditorBox.add_child(posRow);
        this._decorEditorBox.add_child(decorSlidersBox);

        this._decorTabBody.add_child(listRow);
        this._decorTabBody.add_child(this._decorEmptyLabel);
        this._decorTabBody.add_child(this._decorEditorBox);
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

    _grabHexFocus() {
        if (!this._hexEntry || this._destroyed)
            return;
        if (!this._hexModalGrab) {
            try {
                this._hexModalGrab = Main.pushModal(this._hexEntry, {
                    actionMode: Shell.ActionMode.POPUP,
                });
            } catch (_e) {
                this._hexModalGrab = null;
            }
        }
        global.stage.set_key_focus(this._hexEntry.clutter_text);
    }

    _releaseHexFocus() {
        if (this._hexModalGrab) {
            try {
                Main.popModal(this._hexModalGrab);
            } catch (_e) {}
            this._hexModalGrab = null;
        }
    }

    _setViewMode(mode) {
        const nextMode = (mode === 'theme' || mode === 'calendar' || mode === 'power') ? mode : 'main';
        if (nextMode !== 'theme')
            this._releaseHexFocus();
        this._viewMode = nextMode;
        this._mainView.visible = nextMode === 'main';
        this._themeView.visible = nextMode === 'theme';
        this._calendarView.visible = nextMode === 'calendar';
        this._powerView.visible = nextMode === 'power';

        if (nextMode === 'theme') {
            this._editThemeBtn.add_style_class_name('active');
            this._syncThemeEditor();
        } else {
            this._editThemeBtn.remove_style_class_name('active');
        }

        if (nextMode === 'power')
            this._powerBtn.add_style_class_name('active');
        else
            this._powerBtn.remove_style_class_name('active');

        if (nextMode === 'calendar') {
            this._notifBtn.add_style_class_name('active');
            this._syncNotifications();
            this._syncCalendarGrid();
        } else {
            this._notifBtn.remove_style_class_name('active');
        }

        if (this._expanded) {
            const targetW = nextMode === 'calendar' ? CALENDAR_WIDTH : EXPANDED_WIDTH;
            const [, targetH] = this._island.get_preferred_height(targetW);
            const { duration, mode: animMode } = this._getAnimSpec();
            this._island.remove_all_transitions();
            this._island.ease({
                width: targetW,
                height: targetH,
                duration,
                mode: animMode,
                onComplete: () => {
                    if (this._expanded && !this._destroyed)
                        this._island.set_height(-1);
                },
            });
        }
    }

    _updateColorBadges() {
        if (!this._themeManager)
            return;
        const c1Css = this._themeManager.getColorCss('color1', 1.0);
        const c2Css = this._themeManager.getColorCss('color2', 1.0);
        const fCss = this._themeManager.getColorCss('fontColor', 1.0);
        this._slot1Btn.dot.style = `background-color: ${c1Css};`;
        this._slot2Btn.dot.style = `background-color: ${c2Css};`;
        this._fontSlotBtn.dot.style = `background-color: ${fCss};`;
        if (!this._editingHex && this._hexEntry)
            this._hexEntry.text = this._themeManager.getColorHex(this._activeColorSlot);
    }

    _syncThemeEditor() {
        if (!this._themeManager || !this._themeView)
            return;
        this._updatingThemeUI = true;
        try {
            const t = this._themeManager.getTheme();
            this._gradientSwitch.setState(t.gradient);
            this._slotBox.visible = true;
            this._slot1Btn.label.text = t.gradient ? 'Top' : 'Bg';
            this._slot2Btn.btn.visible = t.gradient;

            this._bounceSwitch.setState(t.bounce);
            this._bounceStyleBox.visible = t.bounce;
            if (t.bounceMode === 'bounce') {
                this._bounceBtn.add_style_class_name('active');
                this._springBtn.remove_style_class_name('active');
            } else {
                this._springBtn.add_style_class_name('active');
                this._bounceBtn.remove_style_class_name('active');
            }

            if (!t.gradient && this._activeColorSlot === 'color2')
                this._activeColorSlot = 'color1';

            this._slot1Btn.btn.remove_style_class_name('active');
            this._slot2Btn.btn.remove_style_class_name('active');
            this._fontSlotBtn.btn.remove_style_class_name('active');
            if (this._activeColorSlot === 'color1')
                this._slot1Btn.btn.add_style_class_name('active');
            else if (this._activeColorSlot === 'color2')
                this._slot2Btn.btn.add_style_class_name('active');
            else
                this._fontSlotBtn.btn.add_style_class_name('active');

            const activeColor = t[this._activeColorSlot];
            this._alphaSlider.slider.value = (t.transparency - 0.10) / 0.85;
            this._alphaSlider.valLabel.text = `${Math.round(t.transparency * 100)}%`;

            this._blurSlider.slider.value = t.blur / 60;
            this._blurSlider.valLabel.text = `${t.blur}px`;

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
            this._syncDecorEditor();
        } finally {
            this._updatingThemeUI = false;
        }
    }

    _setThemeEditorTab(tab) {
        const nextTab = tab === 'decor' ? 'decor' : 'theme';
        this._themeEditorTab = nextTab;
        if (nextTab === 'theme') {
            this._themeTabBtn.add_style_class_name('active');
            this._decorTabBtn.remove_style_class_name('active');
            this._themeTabBody.visible = true;
            this._decorTabBody.visible = false;
            this._themeResetBtn.visible = true;
        } else {
            this._decorTabBtn.add_style_class_name('active');
            this._themeTabBtn.remove_style_class_name('active');
            this._themeTabBody.visible = false;
            this._decorTabBody.visible = true;
            this._themeResetBtn.visible = false;
            this._syncDecorEditor();
        }
        if (this._expanded && this._viewMode === 'theme') {
            const [, targetH] = this._island.get_preferred_height(EXPANDED_WIDTH);
            const { duration, mode: animMode } = this._getAnimSpec();
            this._island.remove_all_transitions();
            this._island.ease({
                width: EXPANDED_WIDTH,
                height: targetH,
                duration,
                mode: animMode,
                onComplete: () => {
                    if (this._expanded && !this._destroyed)
                        this._island.set_height(-1);
                },
            });
        }
    }

    _getActiveDecoration() {
        if (!this._themeManager)
            return null;
        const decors = this._themeManager.getTheme().decorations || [];
        if (decors.length === 0)
            return null;
        let found = decors.find(d => d.id === this._activeDecorId);
        if (!found) {
            found = decors[0];
            this._activeDecorId = found.id;
        }
        return found;
    }

    _syncDecorEditor() {
        if (!this._themeManager || !this._decorTabBody)
            return;
        const wasUpdating = this._updatingThemeUI;
        this._updatingThemeUI = true;
        try {
            if (this._themeEditorTab === 'decor') {
                this._decorTabBtn.add_style_class_name('active');
                this._themeTabBtn.remove_style_class_name('active');
            } else {
                this._themeTabBtn.add_style_class_name('active');
                this._decorTabBtn.remove_style_class_name('active');
            }

            const decors = this._themeManager.getTheme().decorations || [];
            this._decorChipsBox.destroy_all_children();

            if (decors.length === 0) {
                this._activeDecorId = null;
                this._delDecorBtn.visible = false;
                this._decorEmptyLabel.visible = true;
                this._decorEditorBox.visible = false;
                return;
            }

            const active = this._getActiveDecoration();
            this._delDecorBtn.visible = true;
            this._decorEmptyLabel.visible = false;
            this._decorEditorBox.visible = true;

            decors.forEach((d, idx) => {
                const btn = new St.Button({
                    style_class: 'theme-slot-btn',
                    label: `#${idx + 1}`,
                    can_focus: true,
                });
                if (active && d.id === active.id)
                    btn.add_style_class_name('active');
                btn.connect('clicked', () => {
                    this._activeDecorId = d.id;
                    this._syncDecorEditor();
                });
                this._decorChipsBox.add_child(btn);
            });

            ASPECT_RATIOS.forEach((r) => {
                if (active.ratio === r)
                    this._ratioBtns[r].add_style_class_name('active');
                else
                    this._ratioBtns[r].remove_style_class_name('active');
            });

            DECOR_POSITIONS.forEach((pos) => {
                if (active.position === pos)
                    this._posBtns[pos].add_style_class_name('active');
                else
                    this._posBtns[pos].remove_style_class_name('active');
            });

            this._decorZoomSlider.slider.value = (active.zoom - 1.0) / 2.0;
            this._decorZoomSlider.valLabel.text = `${active.zoom.toFixed(1)}x`;

            this._decorSizeSlider.slider.value = (active.size - 48) / 452;
            this._decorSizeSlider.valLabel.text = `${active.size}px`;

            this._decorRadiusSlider.slider.value = active.radius / 90;
            this._decorRadiusSlider.valLabel.text = `${active.radius}px`;

            this._decorOpacitySlider.slider.value = (active.opacity - 0.20) / 0.80;
            this._decorOpacitySlider.valLabel.text = `${Math.round(active.opacity * 100)}%`;

            this._decorOffsetXSlider.slider.value = (active.offsetX + 240) / 480;
            this._decorOffsetXSlider.valLabel.text = `${active.offsetX > 0 ? '+' : ''}${active.offsetX}`;

            this._decorOffsetYSlider.slider.value = (active.offsetY + 240) / 480;
            this._decorOffsetYSlider.valLabel.text = `${active.offsetY > 0 ? '+' : ''}${active.offsetY}`;

            this._updateCropPreview(active);
        } finally {
            this._updatingThemeUI = wasUpdating;
        }
    }

    _loadSourcePixbuf(sourcePath) {
        if (!sourcePath || !GLib.file_test(sourcePath, GLib.FileTest.IS_REGULAR))
            return null;
        if (this._decorPixbufCache.has(sourcePath))
            return this._decorPixbufCache.get(sourcePath);
        try {
            let pix = GdkPixbuf.Pixbuf.new_from_file(sourcePath);
            pix = pix.apply_embedded_orientation() || pix;
            this._decorPixbufCache.set(sourcePath, pix);
            return pix;
        } catch (_e) {
            return null;
        }
    }

    _getCropFrameSize(ratioKey) {
        if (ratioKey === '4:3')
            return [120, 90];
        if (ratioKey === '16:9')
            return [148, 83];
        if (ratioKey === '9:16')
            return [54, 96];
        return [92, 92];
    }

    _updateCropPreview(dec) {
        if (!dec || !this._cropFrame || !this._cropImgActor || !this._cropImgContent)
            return;
        const [fw, fh] = this._getCropFrameSize(dec.ratio);
        this._cropFrame.set_size(fw, fh);

        const pix = this._loadSourcePixbuf(dec.sourcePath);
        if (!pix) {
            this._cropImgActor.visible = false;
            return;
        }

        const pw = pix.get_width();
        const ph = pix.get_height();
        if (pw <= 0 || ph <= 0)
            return;

        if (this._cropLastSource !== dec.sourcePath) {
            try {
                // Downscale preview texture to max 512px for crisp 60fps UI dragging
                const maxDim = Math.max(pw, ph);
                let prevPix = pix;
                if (maxDim > 512) {
                    const s = 512 / maxDim;
                    prevPix = pix.scale_simple(
                        Math.max(1, Math.round(pw * s)),
                        Math.max(1, Math.round(ph * s)),
                        GdkPixbuf.InterpType.BILINEAR
                    );
                }
                this._cropImgContent.set_bytes(
                    prevPix.read_pixel_bytes(),
                    prevPix.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
                    prevPix.get_width(),
                    prevPix.get_height(),
                    prevPix.get_rowstride()
                );
                this._cropLastSource = dec.sourcePath;
            } catch (_e) {}
        }

        const frameRatio = fw / fh;
        const imgRatio = pw / ph;
        let coverW, coverH;
        if (imgRatio > frameRatio) {
            coverH = fh;
            coverW = fh * imgRatio;
        } else {
            coverW = fw;
            coverH = fw / imgRatio;
        }
        const dispW = coverW * dec.zoom;
        const dispH = coverH * dec.zoom;
        const posX = (fw - dispW) * (0.5 + dec.panX * 0.5);
        const posY = (fh - dispH) * (0.5 + dec.panY * 0.5);

        this._cropImgActor.visible = true;
        this._cropImgActor.set_size(Math.round(dispW), Math.round(dispH));
        this._cropImgActor.set_position(Math.round(posX), Math.round(posY));
        this._cropDragGeom = { fw, fh, dispW, dispH };
    }

    _installCropStageDrag() {
        this._removeCropStageDrag();
        this._cropStageCaptureId = global.stage.connect('captured-event', (_stage, event) => {
            if (!this._cropDrag || this._destroyed)
                return Clutter.EVENT_PROPAGATE;
            const type = event.type();
            if (type === Clutter.EventType.MOTION) {
                const dec = this._getActiveDecoration();
                const g = this._cropDragGeom;
                if (dec && g) {
                    const [mx, my] = event.get_coords();
                    const dx = mx - this._cropDrag.startX;
                    const dy = my - this._cropDrag.startY;
                    const rangeX = Math.max(0, g.dispW - g.fw);
                    const rangeY = Math.max(0, g.dispH - g.fh);
                    const nextPanX = rangeX > 0.5
                        ? Math.max(-1, Math.min(1, this._cropDrag.startPanX + (dx * 2) / rangeX))
                        : 0;
                    const nextPanY = rangeY > 0.5
                        ? Math.max(-1, Math.min(1, this._cropDrag.startPanY + (dy * 2) / rangeY))
                        : 0;
                    this._updateActiveDecoration({ panX: nextPanX, panY: nextPanY }, false, true);
                }
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_RELEASE) {
                this._cropDrag = null;
                this._removeCropStageDrag();
                const dec = this._getActiveDecoration();
                if (dec)
                    this._scheduleDecorRecrop(dec.id, 10);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _removeCropStageDrag() {
        if (this._cropStageCaptureId) {
            try { global.stage.disconnect(this._cropStageCaptureId); } catch (_e) {}
            this._cropStageCaptureId = 0;
        }
    }

    _scheduleDecorRecrop(decorId, delayMs = 75) {
        if (this._decorCropDebounceId) {
            GLib.source_remove(this._decorCropDebounceId);
            this._decorCropDebounceId = 0;
        }
        this._decorCropDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._decorCropDebounceId = 0;
            if (this._destroyed || !this._themeManager)
                return GLib.SOURCE_REMOVE;
            const decors = this._themeManager.getTheme().decorations || [];
            const idx = decors.findIndex(d => d.id === decorId);
            if (idx === -1)
                return GLib.SOURCE_REMOVE;
            const d = decors[idx];
            const pix = this._loadSourcePixbuf(d.sourcePath);
            const nextCache = renderDecorationCrop(d, pix);
            if (nextCache && nextCache !== d.cachePath) {
                decors[idx] = { ...d, cachePath: nextCache };
                this._themeManager.updateTheme({ decorations: decors });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _pickDecorationPicture() {
        if (this._pickingDecorationFile)
            return;
        this._pickingDecorationFile = true;
        try {
            const proc = Gio.Subprocess.new(
                [
                    'zenity',
                    '--file-selection',
                    '--title=Choose Decoration Picture',
                    '--file-filter=Images | *.png *.jpg *.jpeg *.webp *.gif *.bmp *.PNG *.JPG *.JPEG *.WEBP',
                ],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, null, (p, res) => {
                this._pickingDecorationFile = false;
                if (this._destroyed)
                    return;
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    const filePath = (stdout || '').trim();
                    if (!filePath || !GLib.file_test(filePath, GLib.FileTest.IS_REGULAR))
                        return;
                    this._addDecorationFromFile(filePath);
                } catch (_e) {}
            });
        } catch (e) {
            this._pickingDecorationFile = false;
            log(`[LiquidIsland] Failed to open file chooser: ${e.message}`);
        }
    }

    _addDecorationFromFile(filePath) {
        if (!this._themeManager)
            return;
        const pix = this._loadSourcePixbuf(filePath);
        const id = `dec_${Date.now()}`;
        const dec = {
            id,
            sourcePath: filePath,
            cachePath: '',
            ratio: '1:1',
            position: 'left',
            zoom: 1.0,
            panX: 0.0,
            panY: 0.0,
            size: 110,
            radius: 18,
            opacity: 1.0,
            offsetX: 0,
            offsetY: 0,
        };
        dec.cachePath = renderDecorationCrop(dec, pix);
        const decors = this._themeManager.getTheme().decorations || [];
        decors.push(dec);
        this._activeDecorId = id;
        this._themeManager.updateTheme({ decorations: decors });
        if (!this._expanded)
            this.expand();
        this._setViewMode('theme');
        this._setThemeEditorTab('decor');
    }

    _updateActiveDecoration(patch, refreshChips = false, recrop = false) {
        if (!this._themeManager)
            return;
        const decors = this._themeManager.getTheme().decorations || [];
        const idx = decors.findIndex(d => d.id === this._activeDecorId);
        if (idx === -1)
            return;
        const updated = { ...decors[idx], ...patch };
        decors[idx] = updated;
        this._themeManager.updateTheme({ decorations: decors });
        if (refreshChips)
            this._syncDecorEditor();
        else
            this._updateCropPreview(updated);
        if (recrop)
            this._scheduleDecorRecrop(updated.id, this._cropDrag ? 90 : 35);
    }

    _deleteActiveDecoration() {
        if (!this._themeManager || !this._activeDecorId)
            return;
        const decors = this._themeManager.getTheme().decorations || [];
        const target = decors.find(d => d.id === this._activeDecorId);
        if (target && target.cachePath && GLib.file_test(target.cachePath, GLib.FileTest.IS_REGULAR)) {
            try { Gio.File.new_for_path(target.cachePath).delete(null); } catch (_e) {}
        }
        const next = decors.filter(d => d.id !== this._activeDecorId);
        this._activeDecorId = next.length > 0 ? next[0].id : null;
        this._cropLastSource = null;
        this._themeManager.updateTheme({ decorations: next });
        this._syncDecorEditor();
    }

    _syncDecorActors() {
        if (!this._decorLayer || !this._themeManager || this._destroyed)
            return;
        const decors = this._themeManager.getTheme().decorations || [];
        const activeIds = new Set(decors.map(d => d.id));

        for (const [id, entry] of this._decorActors.entries()) {
            if (!activeIds.has(id)) {
                entry.bin.destroy();
                this._decorActors.delete(id);
            }
        }

        decors.forEach((d) => {
            let entry = this._decorActors.get(d.id);
            if (!entry) {
                const bin = new St.Bin({
                    name: 'liquidIslandDecorItem',
                    style_class: 'island-decor-item',
                    reactive: false,
                });
                this._decorLayer.add_child(bin);
                entry = { bin, lastCachePath: '' };
                this._decorActors.set(d.id, entry);
            }

            const [dw, dh] = getDecorationDimensions(d.ratio, d.size);
            entry.bin.set_size(dw, dh);
            entry.bin.opacity = Math.round(d.opacity * 255);

            let imgPath = d.cachePath;
            if ((!imgPath || !GLib.file_test(imgPath, GLib.FileTest.IS_REGULAR)) && d.sourcePath)
                imgPath = renderDecorationCrop(d, this._loadSourcePixbuf(d.sourcePath));

            const bgCss = (imgPath && GLib.file_test(imgPath, GLib.FileTest.IS_REGULAR))
                ? `background-image: url("${Gio.File.new_for_path(imgPath).get_uri()}"); background-size: cover;`
                : '';
            entry.bin.set_style(`border-radius: ${d.radius}px; ${bgCss}`);
        });

        this._decorLayer.visible = this._expanded && decors.length > 0;
        this._syncDecorPositions();
    }

    _syncDecorPositions() {
        if (!this._decorLayer || !this._island || !this._themeManager || this._destroyed)
            return;
        const decors = this._themeManager.getTheme().decorations || [];
        if (decors.length === 0)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;

        const [ix, iy] = this._island.get_transformed_position();
        const [iw, ih] = this._island.get_transformed_size();
        if (iw <= 0 || ih <= 0)
            return;

        const gap = 12;
        const pad = 10;
        const minX = mon.x + 6;
        const maxXBase = mon.x + mon.width - 6;
        const minY = mon.y + 6;
        const maxYBase = mon.y + mon.height - 6;

        const clampBox = (x, y, w, h) => [
            Math.max(minX, Math.min(maxXBase - w, x)),
            Math.max(minY, Math.min(maxYBase - h, y)),
        ];

        const overlaps = (ax, ay, aw, ah, b, margin) =>
            ax < b.x + b.w + margin &&
            ax + aw + margin > b.x &&
            ay < b.y + b.h + margin &&
            ay + ah + margin > b.y;

        const placed = [{ x: ix, y: iy, w: iw, h: ih }];

        decors.forEach((d) => {
            const entry = this._decorActors.get(d.id);
            if (!entry)
                return;
            const [dw, dh] = getDecorationDimensions(d.ratio, d.size);
            let tx, ty;
            if (d.position === 'right') {
                tx = ix + iw + gap + d.offsetX;
                ty = iy + Math.round((ih - dh) / 2) + d.offsetY;
            } else if (d.position === 'bottom') {
                tx = ix + Math.round((iw - dw) / 2) + d.offsetX;
                ty = iy + ih + gap + d.offsetY;
            } else {
                tx = ix - gap - dw + d.offsetX;
                ty = iy + Math.round((ih - dh) / 2) + d.offsetY;
            }

            let [dx, dy] = clampBox(tx, ty, dw, dh);

            // Gravity snap: resolve any overlap with the island or earlier decorations
            for (let pass = 0; pass < placed.length * 2 + 2; pass++) {
                const blocker = placed.find(p => overlaps(dx, dy, dw, dh, p, pad));
                if (!blocker)
                    break;

                const candidates = [
                    { x: blocker.x - pad - dw, y: dy, bias: d.position === 'left' ? 0 : 20 },
                    { x: blocker.x + blocker.w + pad, y: dy, bias: d.position === 'right' ? 0 : 20 },
                    { x: dx, y: blocker.y + blocker.h + pad, bias: d.position === 'bottom' ? 0 : 10 },
                    { x: dx, y: blocker.y - pad - dh, bias: 25 },
                ];

                let best = null;
                let bestScore = Infinity;
                for (const c of candidates) {
                    const [cx, cy] = clampBox(c.x, c.y, dw, dh);
                    if (placed.some(p => overlaps(cx, cy, dw, dh, p, pad)))
                        continue;
                    const dist = Math.hypot(cx - tx, cy - ty) + c.bias;
                    if (dist < bestScore) {
                        bestScore = dist;
                        best = [cx, cy];
                    }
                }

                if (best) {
                    [dx, dy] = best;
                    break;
                } else {
                    // Fallback nudge along primary gravity direction
                    if (d.position === 'left')
                        dx = blocker.x - pad - dw;
                    else if (d.position === 'right')
                        dx = blocker.x + blocker.w + pad;
                    else
                        dy = blocker.y + blocker.h + pad;
                    [dx, dy] = clampBox(dx, dy, dw, dh);
                }
            }

            placed.push({ x: dx, y: dy, w: dw, h: dh });
            entry.bin.set_position(Math.round(dx), Math.round(dy));
        });
    }

    _applyTheme() {
        if (!this._island || !this._themeManager)
            return;
        const t = this._themeManager.getTheme();
        this._island.set_style(
            this._themeManager.getIslandStyle(this._expanded, Boolean(this._island.hover))
        );
        if (this._blurEffect && this._blurActor) {
            if (this._blurEffect.sigma !== t.blur)
                this._blurEffect.sigma = t.blur;
            const showBlur = t.blur > 0;
            if (this._blurActor.visible !== showBlur)
                this._blurActor.visible = showBlur;
        }
        this._syncDecorActors();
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
        bind('calendar-changed', () => {
            if (this._viewMode === 'calendar')
                this._syncCalendarGrid(true);
        });
        bind('notifications-changed', () => this._syncNotifications());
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

        const scheduleFs = () => this._scheduleFullscreenCheck();
        this._fsSignalIds.push(
            [global.window_manager, global.window_manager.connect('minimize', scheduleFs)],
            [global.window_manager, global.window_manager.connect('unminimize', scheduleFs)],
            [global.window_manager, global.window_manager.connect('size-change', scheduleFs)],
            [global.window_manager, global.window_manager.connect('size-changed', scheduleFs)],
            [global.window_manager, global.window_manager.connect('map', scheduleFs)],
            [global.window_manager, global.window_manager.connect('destroy', scheduleFs)],
            [global.display, global.display.connect('notify::focus-window', scheduleFs)],
            [global.display, global.display.connect('in-fullscreen-changed', scheduleFs)],
            [global.display, global.display.connect('window-entered-monitor', scheduleFs)],
            [global.display, global.display.connect('window-left-monitor', scheduleFs)],
            [global.workspace_manager, global.workspace_manager.connect('active-workspace-changed', scheduleFs)],
            [Main.overview, Main.overview.connect('showing', scheduleFs)],
            [Main.overview, Main.overview.connect('hiding', scheduleFs)]
        );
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
        this._updateFullscreenAutoHide();
    }

    _syncNotifications() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        const items = this._services.getNotifications();
        const hasUnread = items.length > 0 || Boolean(dateMenu && dateMenu._indicator && dateMenu._indicator.visible);
        this._notifIcon.visible = hasUnread;
        if (hasUnread)
            this._notifBtn.add_style_class_name('has-notif');
        else
            this._notifBtn.remove_style_class_name('has-notif');

        if (this._dndSwitch) {
            this._updatingNotifUI = true;
            this._dndSwitch.setState(this._services.getDoNotDisturb());
            this._updatingNotifUI = false;
        }

        if (this._notifListBox) {
            this._notifListBox.destroy_all_children();
            this._clearNotifsBtn.visible = items.length > 0;

            if (items.length === 0) {
                const emptyBox = new St.BoxLayout({
                    style_class: 'island-notif-empty',
                    vertical: true,
                    y_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    x_align: Clutter.ActorAlign.CENTER,
                });
                emptyBox.add_child(new St.Icon({
                    icon_name: 'notifications-disabled-symbolic',
                    icon_size: 26,
                    style_class: 'island-notif-empty-icon',
                }));
                emptyBox.add_child(new St.Label({
                    style_class: 'island-notif-empty-text',
                    text: 'No Notifications',
                }));
                this._notifListBox.add_child(emptyBox);
            } else {
                items.forEach((item) => {
                    const card = new St.BoxLayout({
                        style_class: 'island-notif-card',
                        vertical: false,
                    });
                    const icon = new St.Icon({
                        icon_size: 20,
                        style_class: 'island-notif-app-icon',
                        y_align: Clutter.ActorAlign.START,
                    });
                    if (item.gicon)
                        icon.gicon = item.gicon;
                    else
                        icon.icon_name = 'preferences-system-notifications-symbolic';

                    const textBox = new St.BoxLayout({
                        vertical: true,
                        x_expand: true,
                        style: 'spacing: 2px;',
                    });
                    const titleLbl = new St.Label({
                        style_class: 'island-notif-title',
                        text: item.title,
                    });
                    titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    textBox.add_child(titleLbl);

                    if (item.body) {
                        const bodyLbl = new St.Label({
                            style_class: 'island-notif-body',
                            text: item.body,
                        });
                        bodyLbl.clutter_text.line_wrap = true;
                        bodyLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                        textBox.add_child(bodyLbl);
                    }

                    const closeBtn = new St.Button({
                        style_class: 'island-notif-close-btn',
                        can_focus: true,
                        y_align: Clutter.ActorAlign.START,
                        child: new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 12 }),
                    });
                    closeBtn.connect('clicked', () => {
                        this._services.dismissNotification(item.notification);
                    });

                    card.add_child(icon);
                    card.add_child(textBox);
                    card.add_child(closeBtn);
                    this._notifListBox.add_child(card);
                });
            }
        }
        this._reposition();
    }

    _shiftCalendarMonth(delta) {
        const y = this._calMonthDate.getFullYear();
        const m = this._calMonthDate.getMonth();
        this._calMonthDate = new Date(y, m + delta, 1);
        this._syncCalendarGrid();
    }

    _syncCalendarGrid(skipRequest = false) {
        if (!this._calGridBox)
            return;

        const year = this._calMonthDate.getFullYear();
        const month = this._calMonthDate.getMonth();
        const months = [
            'January', 'February', 'March', 'April', 'May', 'June',
            'July', 'August', 'September', 'October', 'November', 'December',
        ];
        this._calMonthLabel.text = `${months[month]} ${year}`;

        const firstOfMonth = new Date(year, month, 1);
        const startOffset = firstOfMonth.getDay();
        const gridStart = new Date(year, month, 1 - startOffset);
        const gridEnd = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + 42);

        if (!skipRequest)
            this._services.requestCalendarRange(gridStart, gridEnd);

        const today = new Date();
        const isSameDay = (a, b) =>
            a.getFullYear() === b.getFullYear() &&
            a.getMonth() === b.getMonth() &&
            a.getDate() === b.getDate();

        for (let i = 0; i < 42; i++) {
            const cell = this._calDayCells[i];
            const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
            cell.dateObj = d;
            cell.numLbl.text = String(d.getDate()).padStart(2, '0');
            cell.evDot.visible = this._services.hasCalendarEvents(d);

            if (d.getMonth() !== month)
                cell.btn.add_style_class_name('other-month');
            else
                cell.btn.remove_style_class_name('other-month');

            if (isSameDay(d, today))
                cell.btn.add_style_class_name('today');
            else
                cell.btn.remove_style_class_name('today');

            if (isSameDay(d, this._calSelectedDate))
                cell.btn.add_style_class_name('selected');
            else
                cell.btn.remove_style_class_name('selected');
        }

        this._syncCalendarEvents();
    }

    _syncCalendarEvents() {
        if (!this._calEventsList)
            return;

        const sel = this._calSelectedDate;
        const today = new Date();
        const isToday =
            sel.getFullYear() === today.getFullYear() &&
            sel.getMonth() === today.getMonth() &&
            sel.getDate() === today.getDate();

        const gdt = GLib.DateTime.new_local(sel.getFullYear(), sel.getMonth() + 1, sel.getDate(), 0, 0, 0);
        this._calEventsHeader.text = isToday ? 'Today' : gdt.format('%b %-d, %Y');

        const dayStart = new Date(sel.getFullYear(), sel.getMonth(), sel.getDate(), 0, 0, 0);
        const dayEnd = new Date(sel.getFullYear(), sel.getMonth(), sel.getDate() + 1, 0, 0, 0);
        const events = this._services.getCalendarEvents(dayStart, dayEnd);

        this._calEventsList.destroy_all_children();
        if (events.length === 0) {
            this._calEventsList.add_child(new St.Label({
                style_class: 'island-cal-event-empty',
                text: 'No Events',
            }));
            return;
        }

        const fmtTime = (dt) => {
            const h = dt.getHours();
            const m = String(dt.getMinutes()).padStart(2, '0');
            const ampm = h >= 12 ? 'PM' : 'AM';
            const h12 = (h % 12) || 12;
            return `${h12}:${m} ${ampm}`;
        };

        events.slice(0, 3).forEach((ev) => {
            const row = new St.BoxLayout({
                style_class: 'island-cal-event-row',
                vertical: false,
            });
            const bar = new St.Widget({ style_class: 'island-cal-event-bar' });
            const infoBox = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                style: 'spacing: 1px;',
            });
            const summaryLbl = new St.Label({
                style_class: 'island-cal-event-title',
                text: ev.summary || 'Event',
            });
            summaryLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const timeText = ev.allDay
                ? 'All Day'
                : `${fmtTime(ev.date)} – ${fmtTime(ev.end)}`;
            const timeLbl = new St.Label({
                style_class: 'island-cal-event-time',
                text: timeText,
            });
            infoBox.add_child(summaryLbl);
            infoBox.add_child(timeLbl);
            row.add_child(bar);
            row.add_child(infoBox);
            this._calEventsList.add_child(row);
        });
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
                this._mediaSection.visible = false;
            } else {
                this._mediaSection.visible = true;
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
            onStopped: () => {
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

        const decors = this._themeManager ? (this._themeManager.getTheme().decorations || []) : [];
        if (this._decorLayer) {
            this._decorLayer.remove_all_transitions();
            this._decorLayer.visible = decors.length > 0;
            if (decors.length > 0) {
                this._decorLayer.opacity = 0;
                this._syncDecorPositions();
                this._decorLayer.ease({
                    opacity: 255,
                    duration: Math.max(120, Math.round(duration * 0.7)),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        }

        this._reposition();
        this._installOutsideDismiss();
    }

    collapse() {
        if (!this._expanded || this._destroyed)
            return;
        this._expanded = false;
        this._animating = true;
        this._cropDrag = null;
        this._removeCropStageDrag();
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

        if (this._decorLayer && this._decorLayer.visible) {
            this._decorLayer.remove_all_transitions();
            this._decorLayer.ease({
                opacity: 0,
                duration: Math.min(110, Math.round(duration * 0.38)),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (!this._expanded && !this._destroyed && this._decorLayer)
                        this._decorLayer.visible = false;
                },
            });
        }

        this._island.remove_all_transitions();
        this._island.set_size(startW, startH);
        this._island.ease({
            width: targetW,
            height: targetH,
            duration,
            mode,
            onStopped: () => {
                this._animating = false;
                if (!this._expanded && !this._destroyed) {
                    this._expandedBody.visible = false;
                    this._setViewMode('main');
                    this._island.remove_style_class_name('expanded');
                    this._island.set_size(-1, -1);
                    this._applyTheme();
                    this._reposition();
                    this._chrome.queue_relayout();
                    global.stage.queue_redraw();
                    this._scheduleAutoHide();
                }
            },
        });
    }

    _hasBlockingFullWindow() {
        if (Main.overview && Main.overview.visible)
            return false;
        const primaryIdx = Main.layoutManager.primaryIndex;
        const mon = Main.layoutManager.primaryMonitor;
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return false;
        return ws.list_windows().some((w) => {
            if (!w || w.minimized || !w.showing_on_its_workspace())
                return false;
            if (w.window_type !== Meta.WindowType.NORMAL || w.skip_taskbar)
                return false;
            if (w.get_monitor() !== primaryIdx)
                return false;
            if (w.is_fullscreen() || (w.maximized_horizontally && w.maximized_vertically))
                return true;
            if (mon) {
                const r = w.get_frame_rect();
                if (r.y <= mon.y + 8 && r.width >= mon.width - 4 && r.height >= mon.height - 60)
                    return true;
            }
            return false;
        });
    }

    _scheduleFullscreenCheck() {
        if (this._destroyed || this._fsCheckTimerId)
            return;
        this._fsCheckTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._fsCheckTimerId = 0;
            if (!this._destroyed)
                this._updateFullscreenAutoHide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _isPointerInRevealZone() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return false;
        const [px, py] = global.get_pointer();
        const [cw] = this._getCollapsedDimensions();
        const halfW = Math.max(cw, 180) / 2 + 16;
        const centerX = monitor.x + monitor.width / 2;
        return py >= monitor.y && py <= monitor.y + 48 &&
               px >= centerX - halfW && px <= centerX + halfW;
    }

    _updateFullscreenAutoHide() {
        this._fullscreenBlocked = this._hasBlockingFullWindow();
        if (this._fullscreenBlocked) {
            if (!this._expanded && !this._isPointerInRevealZone())
                this._setAutoHidden(true);
            else if (!this._islandAutoHidden)
                this._startRevealLeaveWatch();
        } else {
            this._cancelAutoHideTimer();
            this._setAutoHidden(false);
        }
    }

    _cancelAutoHideTimer() {
        if (this._autoHideTimerId) {
            GLib.source_remove(this._autoHideTimerId);
            this._autoHideTimerId = 0;
        }
    }

    _startRevealLeaveWatch() {
        if (this._autoHideTimerId || !this._fullscreenBlocked || this._destroyed)
            return;
        this._autoHideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            if (this._destroyed || !this._fullscreenBlocked || this._islandAutoHidden) {
                this._autoHideTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._expanded)
                return GLib.SOURCE_CONTINUE;

            if (!this._isPointerInRevealZone()) {
                this._autoHideTimerId = 0;
                this._setAutoHidden(true);
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _scheduleAutoHide() {
        this._startRevealLeaveWatch();
    }

    _revealFromAutoHide() {
        this._cancelAutoHideTimer();
        this._setAutoHidden(false);
        this._startRevealLeaveWatch();
    }

    _setAutoHidden(hidden) {
        if (this._islandAutoHidden === hidden || this._destroyed)
            return;
        this._islandAutoHidden = hidden;

        const { duration } = this._getAnimSpec();
        const t = this._themeManager ? this._themeManager.getTheme() : { bounce: true };
        const revealMode = t.bounce
            ? Clutter.AnimationMode.EASE_OUT_BACK
            : Clutter.AnimationMode.EASE_OUT_CUBIC;

        if (hidden) {
            this._islandHoverZone.reactive = false;
            this._island.reactive = false;
            this._island.remove_all_transitions();
            this._island.ease({
                translation_y: -52,
                opacity: 0,
                duration: Math.max(140, Math.round(duration * 0.65)),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => {
                    if (this._islandAutoHidden && !this._destroyed) {
                        this._island.visible = false;
                        this._islandHoverZone.visible = false;
                    }
                },
            });

            this._thinBar.visible = true;
            this._thinBar.opacity = 0;
            this._thinBar.remove_all_transitions();
            this._thinBar.ease({
                opacity: 255,
                duration: Math.max(140, Math.round(duration * 0.65)),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._thinBar.remove_all_transitions();
            this._thinBar.opacity = 0;
            this._thinBar.visible = false;

            this._islandHoverZone.visible = true;
            this._islandHoverZone.reactive = true;
            this._island.visible = true;
            this._island.reactive = true;
            this._island.remove_all_transitions();
            this._island.ease({
                translation_y: 0,
                duration,
                mode: revealMode,
            });
            this._island.ease({
                opacity: 255,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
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
                if (this._pickingDecorationFile || this._cropDrag)
                    return Clutter.EVENT_PROPAGATE;
                const [ex, ey] = event.get_coords();
                if (this._hexModalGrab && this._hexEntry) {
                    const [hx, hy] = this._hexEntry.get_transformed_position();
                    const [hw, hh] = this._hexEntry.get_transformed_size();
                    if (ex < hx || ex > hx + hw || ey < hy || ey > hy + hh)
                        this._releaseHexFocus();
                }
                if (!this._isPointInsideIsland(ex, ey))
                    this.collapse();
            }

            return Clutter.EVENT_PROPAGATE;
        });

        // 2. Collapse if user switches focus to another window
        this._focusWindowSignalId = global.display.connect('notify::focus-window', () => {
            if (this._expanded && !this._isScreenshotUiOpen() && !this._pickingDecorationFile)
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
            if (this._isScreenshotUiOpen() || this._pickingDecorationFile || this._cropDrag)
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

        if (!this._expanded && !this._animating)
            this._island.set_size(-1, -1);

        const x = monitor.x + Math.round((monitor.width - CALENDAR_WIDTH) / 2);
        const y = monitor.y;
        this._chrome.set_position(x, y);
    }

    _initUserProfile() {
        const uname = GLib.get_user_name() || 'user';
        this._syncProfile();

        Gio.DBus.system.call(
            'org.freedesktop.Accounts',
            '/org/freedesktop/Accounts',
            'org.freedesktop.Accounts',
            'FindUserByName',
            GLib.Variant.new_tuple([GLib.Variant.new_string(uname)]),
            GLib.VariantType.new('(o)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const out = conn.call_finish(res);
                    const [userPath] = out.deep_unpack();
                    if (!userPath)
                        return;
                    this._acctUserPath = userPath;
                    this._fetchAccountsProps(userPath);
                    this._acctDbusSubId = Gio.DBus.system.signal_subscribe(
                        'org.freedesktop.Accounts',
                        'org.freedesktop.DBus.Properties',
                        'PropertiesChanged',
                        userPath,
                        null,
                        Gio.DBusSignalFlags.NONE,
                        (_c, _sender, _path, _iface, _signal, params) => {
                            if (this._destroyed)
                                return;
                            try {
                                const [ifaceName, changed] = params.deep_unpack();
                                if (ifaceName === 'org.freedesktop.Accounts.User' && changed) {
                                    const unpack = (v) => (v && typeof v.deep_unpack === 'function') ? v.deep_unpack() : v;
                                    if (changed.IconFile !== undefined)
                                        this._profileIconFile = String(unpack(changed.IconFile) || '');
                                    if (changed.RealName !== undefined)
                                        this._profileRealName = String(unpack(changed.RealName) || '');
                                    this._syncProfile();
                                }
                            } catch (_e) {}
                        }
                    );
                } catch (_e) {}
            }
        );
    }

    _fetchAccountsProps(userPath) {
        Gio.DBus.system.call(
            'org.freedesktop.Accounts',
            userPath,
            'org.freedesktop.DBus.Properties',
            'GetAll',
            GLib.Variant.new_tuple([GLib.Variant.new_string('org.freedesktop.Accounts.User')]),
            GLib.VariantType.new('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const out = conn.call_finish(res);
                    const [props] = out.deep_unpack();
                    if (props) {
                        const unpack = (v) => (v && typeof v.deep_unpack === 'function') ? v.deep_unpack() : v;
                        if (props.IconFile !== undefined)
                            this._profileIconFile = String(unpack(props.IconFile) || '');
                        if (props.RealName !== undefined)
                            this._profileRealName = String(unpack(props.RealName) || '');
                        this._syncProfile();
                    }
                } catch (_e) {}
            }
        );
    }

    _syncProfile() {
        if (this._destroyed || !this._profileAvatar)
            return;
        const uname = GLib.get_user_name() || 'user';
        const glReal = GLib.get_real_name();
        const rawReal = this._profileRealName || (glReal && glReal !== 'Unknown' ? glReal : '');
        const displayName = (rawReal && rawReal.trim()) ? rawReal.trim() : uname;

        this._profileNameLabel.text = displayName;
        this._profileInitialLabel.text = displayName.slice(0, 1).toUpperCase() || 'U';

        const candidates = [];
        if (this._profileIconFile)
            candidates.push(this._profileIconFile);
        candidates.push(`/var/lib/AccountsService/icons/${uname}`);
        candidates.push(GLib.build_filenamev([GLib.get_home_dir(), '.face']));
        candidates.push(GLib.build_filenamev([GLib.get_home_dir(), '.face.icon']));

        const validPath = candidates.find(p => p && GLib.file_test(p, GLib.FileTest.IS_REGULAR));
        if (validPath) {
            const uri = Gio.File.new_for_path(validPath).get_uri();
            this._profileInitialLabel.visible = false;
            this._profileAvatar.remove_style_class_name('no-avatar');
            this._profileAvatar.set_style(
                `background-image: url("${uri}"); background-size: cover;`
            );
        } else {
            this._profileInitialLabel.visible = true;
            this._profileAvatar.add_style_class_name('no-avatar');
            this._profileAvatar.set_style(null);
        }
    }

    destroy() {
        this._destroyed = true;
        this._removeCropStageDrag();
        if (this._decorCropDebounceId) {
            GLib.source_remove(this._decorCropDebounceId);
            this._decorCropDebounceId = 0;
        }
        this._decorPixbufCache.clear();
        if (this._decorLayer) {
            Main.layoutManager.removeChrome(this._decorLayer);
            this._decorLayer.destroy();
            this._decorLayer = null;
        }
        this._decorActors.clear();
        if (this._acctDbusSubId) {
            try { Gio.DBus.system.signal_unsubscribe(this._acctDbusSubId); } catch (_e) {}
            this._acctDbusSubId = 0;
        }
        this._releaseHexFocus();
        this._removeOutsideDismiss();
        this._cancelAutoHideTimer();
        if (this._fsCheckTimerId) {
            GLib.source_remove(this._fsCheckTimerId);
            this._fsCheckTimerId = 0;
        }
        this._fsSignalIds.forEach(([obj, id]) => {
            try { obj.disconnect(id); } catch (_e) {}
        });
        this._fsSignalIds = [];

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
