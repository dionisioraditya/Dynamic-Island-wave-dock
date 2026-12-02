'use strict';

const { Gio, GLib, NM, Shell, UPowerGlib } = imports.gi;
const Calendar = imports.ui.calendar;
const Main = imports.ui.main;
const MessageTray = imports.ui.messageTray;
const Signals = imports.signals;
const Volume = imports.ui.status.volume;

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const GSD_POWER_NAME = 'org.gnome.SettingsDaemon.Power';
const GSD_POWER_PATH = '/org/gnome/SettingsDaemon/Power';
const GSD_POWER_SCREEN_IFACE = 'org.gnome.SettingsDaemon.Power.Screen';

const MPRIS_PLAYER_XML = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="PlayPause"/>
    <method name="Next"/>
    <method name="Previous"/>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
  </interface>
</node>`;

const MprisPlayerProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_PLAYER_XML);

const GSD_SCREEN_XML = `
<node>
  <interface name="org.gnome.SettingsDaemon.Power.Screen">
    <property name="Brightness" type="i" access="readwrite"/>
  </interface>
</node>`;

const GsdScreenProxy = Gio.DBusProxy.makeProxyWrapper(GSD_SCREEN_XML);

const BLUEZ_ADAPTER_XML = `
<node>
  <interface name="org.bluez.Adapter1">
    <property name="Powered" type="b" access="readwrite"/>
    <property name="Alias" type="s" access="read"/>
  </interface>
</node>`;

const BluezAdapterProxy = Gio.DBusProxy.makeProxyWrapper(BLUEZ_ADAPTER_XML);

/**
 * Aggregates clock, battery, Wi-Fi, Bluetooth, audio volume,
 * screen brightness, and MPRIS media playback for the Dynamic Island.
 */
var SystemServices = class SystemServices {
    constructor() {
        this._destroyed = false;
        this._clockTimerId = 0;

        // NetworkManager
        this._nmClient = null;
        this._nmSignalIds = [];

        // UPower
        this._upClient = null;
        this._batteryDevice = null;
        this._batterySignalIds = [];

        // Volume
        this._mixer = null;
        this._defaultSink = null;
        this._mixerSignalIds = [];
        this._sinkSignalIds = [];

        // Brightness
        this._screenProxy = null;
        this._screenSignalId = 0;

        // Bluetooth
        this._btProxy = null;
        this._btSignalId = 0;

        // MPRIS
        this._dbusProxy = null;
        this._dbusSignalId = 0;
        this._mprisPlayers = new Map();
        this._activeMprisBus = null;

        // Calendar & Notifications
        this._calendarSource = null;
        this._calendarSignalId = 0;
        this._notifSettings = null;
        this._notifSettingsId = 0;
        this._traySignalIds = [];

        this._initClock();
        this._initBattery();
        this._initNetwork();
        this._initVolume();
        this._initBrightness();
        this._initBluetooth();
        this._initMpris();
        this._initCalendar();
        this._initNotifications();
    }

    // ------------------------------------------------------------------ Clock
    _initClock() {
        this._clockTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            1,
            () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                this.emit('clock-changed');
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    getClockInfo() {
        const now = GLib.DateTime.new_now_local();
        return {
            time: now.format('%H:%M'),
            shortDate: now.format('%b %-d'),
            fullDate: now.format('%A, %b %-d, %Y'),
        };
    }

    // ---------------------------------------------------------------- Battery
    _initBattery() {
        try {
            this._upClient = UPowerGlib.Client.new();
            this._batteryDevice = this._upClient.get_display_device();
            if (this._batteryDevice) {
                const id1 = this._batteryDevice.connect('notify::percentage', () => {
                    this.emit('battery-changed');
                });
                const id2 = this._batteryDevice.connect('notify::state', () => {
                    this.emit('battery-changed');
                });
                this._batterySignalIds.push(id1, id2);
            }
        } catch (e) {
            log(`[LiquidIsland] UPower init failed: ${e.message}`);
        }
    }

    getBatteryInfo() {
        if (!this._batteryDevice || !this._batteryDevice.is_present) {
            return { present: false, percentage: 100, charging: false, iconName: 'battery-full-symbolic' };
        }
        const pct = Math.round(this._batteryDevice.percentage || 0);
        const state = this._batteryDevice.state;
        const charging =
            state === UPowerGlib.DeviceState.CHARGING ||
            state === UPowerGlib.DeviceState.FULLY_CHARGED ||
            state === UPowerGlib.DeviceState.PENDING_CHARGE;

        let level = 'full';
        if (pct <= 15) level = 'caution';
        else if (pct <= 35) level = 'low';
        else if (pct <= 70) level = 'good';

        const iconName = charging
            ? (pct >= 98 ? 'battery-full-charged-symbolic' : `battery-${level}-charging-symbolic`)
            : `battery-${level}-symbolic`;

        return { present: true, percentage: pct, charging, iconName };
    }

    // ---------------------------------------------------------------- Network
    _initNetwork() {
        try {
            NM.Client.new_async(null, (obj, res) => {
                if (this._destroyed)
                    return;
                try {
                    this._nmClient = NM.Client.new_finish(res);
                    const emitNet = () => this.emit('network-changed');
                    this._nmSignalIds.push(
                        this._nmClient.connect('notify::wireless-enabled', emitNet),
                        this._nmClient.connect('notify::primary-connection', emitNet),
                        this._nmClient.connect('notify::state', emitNet)
                    );
                    emitNet();
                } catch (e) {
                    log(`[LiquidIsland] NM init error: ${e.message}`);
                }
            });
        } catch (e) {
            log(`[LiquidIsland] NM async failed: ${e.message}`);
        }
    }

    getNetworkInfo() {
        if (!this._nmClient) {
            return { wirelessEnabled: false, connected: false, label: 'Network', iconName: 'network-wireless-offline-symbolic' };
        }
        const wirelessEnabled = Boolean(this._nmClient.wireless_enabled);
        const primary = this._nmClient.get_primary_connection();
        const connected = Boolean(primary && primary.get_state() === NM.ActiveConnectionState.ACTIVATED);

        let label = wirelessEnabled ? 'Wi-Fi' : 'Wi-Fi Off';
        let iconName = wirelessEnabled ? 'network-wireless-offline-symbolic' : 'network-wireless-disabled-symbolic';

        if (connected && primary) {
            const type = primary.get_connection_type();
            if (type === '802-3-ethernet') {
                label = 'Ethernet';
                iconName = 'network-wired-symbolic';
            } else {
                label = primary.get_id() || 'Connected';
                iconName = 'network-wireless-signal-excellent-symbolic';
            }
        }
        return { wirelessEnabled, connected, label, iconName };
    }

    toggleWifi() {
        if (this._nmClient)
            this._nmClient.wireless_enabled = !this._nmClient.wireless_enabled;
    }

    // ----------------------------------------------------------------- Volume
    _initVolume() {
        try {
            this._mixer = Volume.getMixerControl();
            this._mixerSignalIds.push(
                this._mixer.connect('default-sink-changed', () => this._bindDefaultSink()),
                this._mixer.connect('state-changed', () => this._bindDefaultSink())
            );
            this._bindDefaultSink();
        } catch (e) {
            log(`[LiquidIsland] Volume init failed: ${e.message}`);
        }
    }

    _unbindSink() {
        if (this._defaultSink) {
            this._sinkSignalIds.forEach(id => this._defaultSink.disconnect(id));
            this._sinkSignalIds = [];
            this._defaultSink = null;
        }
    }

    _bindDefaultSink() {
        this._unbindSink();
        if (!this._mixer)
            return;
        this._defaultSink = this._mixer.get_default_sink();
        if (this._defaultSink) {
            const emitVol = () => this.emit('volume-changed');
            this._sinkSignalIds.push(
                this._defaultSink.connect('notify::volume', emitVol),
                this._defaultSink.connect('notify::is-muted', emitVol)
            );
        }
        this.emit('volume-changed');
    }

    getVolumeInfo() {
        if (!this._mixer || !this._defaultSink) {
            return { available: false, value: 0, muted: true, iconName: 'audio-volume-muted-symbolic' };
        }
        const maxVol = this._mixer.get_vol_max_norm();
        const rawVol = this._defaultSink.volume;
        const value = maxVol > 0 ? Math.max(0, Math.min(1, rawVol / maxVol)) : 0;
        const muted = Boolean(this._defaultSink.is_muted || value === 0);

        let iconName = 'audio-volume-high-symbolic';
        if (muted) iconName = 'audio-volume-muted-symbolic';
        else if (value < 0.33) iconName = 'audio-volume-low-symbolic';
        else if (value < 0.66) iconName = 'audio-volume-medium-symbolic';

        return { available: true, value, muted, iconName };
    }

    setVolume(fraction) {
        if (!this._mixer || !this._defaultSink)
            return;
        const maxVol = this._mixer.get_vol_max_norm();
        const clamped = Math.max(0, Math.min(1, fraction));
        if (this._defaultSink.is_muted && clamped > 0)
            this._defaultSink.change_is_muted(false);
        this._defaultSink.volume = Math.round(clamped * maxVol);
        this._defaultSink.push_volume();
    }

    toggleMute() {
        if (this._defaultSink)
            this._defaultSink.change_is_muted(!this._defaultSink.is_muted);
    }

    // ------------------------------------------------------------- Brightness
    _initBrightness() {
        try {
            new GsdScreenProxy(
                Gio.DBus.session,
                GSD_POWER_NAME,
                GSD_POWER_PATH,
                (proxy, error) => {
                    if (this._destroyed || error) {
                        if (error)
                            log(`[LiquidIsland] Brightness proxy error: ${error.message}`);
                        return;
                    }
                    this._screenProxy = proxy;
                    this._screenSignalId = this._screenProxy.connect('g-properties-changed', () => {
                        this.emit('brightness-changed');
                    });
                    this.emit('brightness-changed');
                }
            );
        } catch (e) {
            log(`[LiquidIsland] Brightness init failed: ${e.message}`);
        }
    }

    getBrightnessInfo() {
        if (!this._screenProxy || typeof this._screenProxy.Brightness !== 'number' || this._screenProxy.Brightness < 0) {
            return { available: false, value: 0.5 };
        }
        return {
            available: true,
            value: Math.max(0, Math.min(1, this._screenProxy.Brightness / 100.0)),
        };
    }

    setBrightness(fraction) {
        if (!this._screenProxy)
            return;
        const pct = Math.max(1, Math.min(100, Math.round(fraction * 100)));
        this._screenProxy.Brightness = pct;
    }

    // -------------------------------------------------------------- Bluetooth
    _initBluetooth() {
        try {
            new BluezAdapterProxy(
                Gio.DBus.system,
                'org.bluez',
                '/org/bluez/hci0',
                (proxy, error) => {
                    if (this._destroyed || error)
                        return;
                    this._btProxy = proxy;
                    this._btSignalId = this._btProxy.connect('g-properties-changed', () => {
                        this.emit('bluetooth-changed');
                    });
                    this.emit('bluetooth-changed');
                }
            );
        } catch (e) {
            log(`[LiquidIsland] Bluetooth init failed: ${e.message}`);
        }
    }

    getBluetoothInfo() {
        if (!this._btProxy)
            return { available: false, powered: false };
        return {
            available: true,
            powered: Boolean(this._btProxy.Powered),
        };
    }

    toggleBluetooth() {
        if (this._btProxy)
            this._btProxy.Powered = !this._btProxy.Powered;
    }

    // ------------------------------------------------------------------ MPRIS
    _initMpris() {
        try {
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION,
                Gio.DBusProxyFlags.NONE,
                null,
                DBUS_NAME,
                DBUS_PATH,
                DBUS_NAME,
                null,
                (obj, res) => {
                    if (this._destroyed)
                        return;
                    try {
                        this._dbusProxy = Gio.DBusProxy.new_for_bus_finish(res);
                        this._dbusSignalId = this._dbusProxy.connect('g-signal', (_p, _sender, sig, params) => {
                            if (sig !== 'NameOwnerChanged')
                                return;
                            const [name, _oldOwner, newOwner] = params.deep_unpack();
                            if (!name.startsWith(MPRIS_PREFIX))
                                return;
                            if (newOwner)
                                this._attachMprisPlayer(name);
                            else
                                this._detachMprisPlayer(name);
                        });
                        this._dbusProxy.call(
                            'ListNames',
                            null,
                            Gio.DBusCallFlags.NONE,
                            -1,
                            null,
                            (p, r) => {
                                if (this._destroyed)
                                    return;
                                try {
                                    const [names] = p.call_finish(r).deep_unpack();
                                    names.filter(n => n.startsWith(MPRIS_PREFIX))
                                        .forEach(n => this._attachMprisPlayer(n));
                                } catch (e) {
                                    log(`[LiquidIsland] ListNames error: ${e.message}`);
                                }
                            }
                        );
                    } catch (e) {
                        log(`[LiquidIsland] DBus MPRIS init error: ${e.message}`);
                    }
                }
            );
        } catch (e) {
            log(`[LiquidIsland] MPRIS setup failed: ${e.message}`);
        }
    }

    _attachMprisPlayer(busName) {
        if (this._mprisPlayers.has(busName))
            return;
        new MprisPlayerProxy(
            Gio.DBus.session,
            busName,
            '/org/mpris/MediaPlayer2',
            (proxy, error) => {
                if (this._destroyed || error)
                    return;
                const sigId = proxy.connect('g-properties-changed', () => {
                    this._refreshActiveMpris();
                });
                this._mprisPlayers.set(busName, { proxy, sigId });
                this._refreshActiveMpris();
            }
        );
    }

    _detachMprisPlayer(busName) {
        const entry = this._mprisPlayers.get(busName);
        if (!entry)
            return;
        entry.proxy.disconnect(entry.sigId);
        this._mprisPlayers.delete(busName);
        this._refreshActiveMpris();
    }

    _refreshActiveMpris() {
        let bestBus = null;
        for (const [busName, entry] of this._mprisPlayers.entries()) {
            const status = entry.proxy.PlaybackStatus;
            if (status === 'Playing') {
                bestBus = busName;
                break;
            }
            if (!bestBus)
                bestBus = busName;
        }
        this._activeMprisBus = bestBus;
        this.emit('media-changed');
    }

    _extractPlayerInfo(busName, proxy) {
        const rawMeta = proxy.Metadata || {};
        const unpackVal = (v) => (v && typeof v.deep_unpack === 'function') ? v.deep_unpack() : v;

        const title = unpackVal(rawMeta['xesam:title']) || 'Unknown Title';
        const artistRaw = unpackVal(rawMeta['xesam:artist']);
        const artist = Array.isArray(artistRaw) ? artistRaw.join(', ') : (artistRaw || 'Unknown Artist');
        const artUrl = unpackVal(rawMeta['mpris:artUrl']) || null;
        const playing = proxy.PlaybackStatus === 'Playing';
        const playerName = busName.replace(MPRIS_PREFIX, '').split('.')[0];

        return { available: true, busName, playing, title, artist, artUrl, playerName };
    }

    getMediaInfo() {
        if (!this._activeMprisBus || !this._mprisPlayers.has(this._activeMprisBus)) {
            return { available: false, busName: null, playing: false, title: 'No Media Playing', artist: 'Spotify or browser audio will appear here', artUrl: null, playerName: '' };
        }
        const { proxy } = this._mprisPlayers.get(this._activeMprisBus);
        return this._extractPlayerInfo(this._activeMprisBus, proxy);
    }

    getMediaPlayers() {
        const list = [];
        for (const [busName, entry] of this._mprisPlayers.entries())
            list.push(this._extractPlayerInfo(busName, entry.proxy));
        // Keep Playing players first, then stable by busName
        list.sort((a, b) => {
            if (a.playing !== b.playing)
                return a.playing ? -1 : 1;
            return a.busName.localeCompare(b.busName);
        });
        return list;
    }

    _getTargetEntry(busName) {
        const key = busName || this._activeMprisBus;
        return key ? this._mprisPlayers.get(key) : null;
    }

    mediaPlayPause(busName) {
        const entry = this._getTargetEntry(busName);
        if (entry)
            entry.proxy.PlayPauseRemote(() => {});
    }

    mediaNext(busName) {
        const entry = this._getTargetEntry(busName);
        if (entry)
            entry.proxy.NextRemote(() => {});
    }

    mediaPrevious(busName) {
        const entry = this._getTargetEntry(busName);
        if (entry)
            entry.proxy.PreviousRemote(() => {});
    }

    activateMediaPlayer(busName) {
        const key = busName || this._activeMprisBus;
        if (!key)
            return;

        const playerName = key.replace(MPRIS_PREFIX, '').split('.')[0].toLowerCase();

        const activateByAppOrClass = () => {
            const tracker = Shell.WindowTracker.get_default();
            const windows = global.get_window_actors()
                .map(a => a.meta_window)
                .filter(w => w && !w.skip_taskbar);

            const byClass = windows.find(w => {
                const wmClass = (w.get_wm_class() || '').toLowerCase();
                const app = tracker.get_window_app(w);
                const appId = app ? app.get_id().toLowerCase() : '';
                const appName = app ? app.get_name().toLowerCase() : '';
                return wmClass.includes(playerName) ||
                    appId.includes(playerName) ||
                    appName.includes(playerName);
            });
            if (byClass) {
                Main.activateWindow(byClass);
                return;
            }

            const running = Shell.AppSystem.get_default().get_running();
            const matchedApp = running.find(app =>
                app.get_id().toLowerCase().includes(playerName) ||
                app.get_name().toLowerCase().includes(playerName)
            );
            if (matchedApp)
                matchedApp.activate();
        };

        if (!this._dbusProxy) {
            activateByAppOrClass();
            return;
        }

        this._dbusProxy.call(
            'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [key]),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (proxy, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [pid] = proxy.call_finish(res).deep_unpack();
                    const win = global.get_window_actors()
                        .map(a => a.meta_window)
                        .find(w => w && !w.skip_taskbar && w.get_pid() === pid);
                    if (win) {
                        Main.activateWindow(win);
                        return;
                    }
                } catch (_e) {}
                activateByAppOrClass();
            }
        );
    }

    // --------------------------------------------------------------- Calendar
    _initCalendar() {
        try {
            this._calendarSource = new Calendar.DBusEventSource();
            this._calendarSignalId = this._calendarSource.connect('changed', () => {
                this.emit('calendar-changed');
            });
        } catch (e) {
            log(`[LiquidIsland] Calendar init failed: ${e.message}`);
        }
    }

    requestCalendarRange(beginDate, endDate) {
        if (this._calendarSource) {
            try {
                this._calendarSource.requestRange(beginDate, endDate);
            } catch (_e) {}
        }
    }

    hasCalendarEvents(dayDate) {
        if (!this._calendarSource)
            return false;
        try {
            return Boolean(this._calendarSource.hasEvents(dayDate));
        } catch (_e) {
            return false;
        }
    }

    getCalendarEvents(beginDate, endDate) {
        if (!this._calendarSource)
            return [];
        try {
            return this._calendarSource.getEvents(beginDate, endDate) || [];
        } catch (_e) {
            return [];
        }
    }

    // ---------------------------------------------------------- Notifications
    _initNotifications() {
        try {
            this._notifSettings = new Gio.Settings({
                schema_id: 'org.gnome.desktop.notifications',
            });
            this._notifSettingsId = this._notifSettings.connect('changed::show-banners', () => {
                this.emit('notifications-changed');
            });
            const emitNotif = () => this.emit('notifications-changed');
            this._traySignalIds.push(
                Main.messageTray.connect('source-added', emitNotif),
                Main.messageTray.connect('source-removed', emitNotif),
                Main.messageTray.connect('queue-changed', emitNotif)
            );
        } catch (e) {
            log(`[LiquidIsland] Notifications init failed: ${e.message}`);
        }
    }

    getDoNotDisturb() {
        if (!this._notifSettings)
            return false;
        return !this._notifSettings.get_boolean('show-banners');
    }

    setDoNotDisturb(dnd) {
        if (this._notifSettings)
            this._notifSettings.set_boolean('show-banners', !dnd);
    }

    getNotifications() {
        const items = [];
        try {
            const sources = Main.messageTray.getSources();
            for (const source of sources) {
                const notifs = source.notifications || [];
                for (const n of notifs) {
                    items.push({
                        source,
                        notification: n,
                        title: n.title || source.title || 'Notification',
                        body: (n.bannerBodyText || '').replace(/\s+/g, ' ').trim(),
                        gicon: n.gicon || source.icon || null,
                    });
                }
            }
        } catch (e) {
            log(`[LiquidIsland] getNotifications error: ${e.message}`);
        }
        return items.reverse();
    }

    dismissNotification(notification) {
        try {
            notification.destroy(MessageTray.NotificationDestroyedReason.DISMISSED);
        } catch (_e) {}
    }

    clearAllNotifications() {
        try {
            const sources = [...Main.messageTray.getSources()];
            for (const source of sources) {
                const notifs = [...(source.notifications || [])];
                for (const n of notifs) {
                    try {
                        n.destroy(MessageTray.NotificationDestroyedReason.DISMISSED);
                    } catch (_e) {}
                }
            }
        } catch (_e) {}
    }

    destroy() {
        this._destroyed = true;

        if (this._clockTimerId) {
            GLib.source_remove(this._clockTimerId);
            this._clockTimerId = 0;
        }

        if (this._batteryDevice) {
            this._batterySignalIds.forEach(id => this._batteryDevice.disconnect(id));
            this._batterySignalIds = [];
        }

        if (this._nmClient) {
            this._nmSignalIds.forEach(id => this._nmClient.disconnect(id));
            this._nmSignalIds = [];
        }

        this._unbindSink();
        if (this._mixer) {
            this._mixerSignalIds.forEach(id => this._mixer.disconnect(id));
            this._mixerSignalIds = [];
        }

        if (this._screenProxy && this._screenSignalId) {
            this._screenProxy.disconnect(this._screenSignalId);
            this._screenSignalId = 0;
        }

        if (this._btProxy && this._btSignalId) {
            this._btProxy.disconnect(this._btSignalId);
            this._btSignalId = 0;
        }

        if (this._dbusProxy && this._dbusSignalId) {
            this._dbusProxy.disconnect(this._dbusSignalId);
            this._dbusSignalId = 0;
        }

        for (const entry of this._mprisPlayers.values())
            entry.proxy.disconnect(entry.sigId);
        this._mprisPlayers.clear();

        if (this._calendarSource && this._calendarSignalId) {
            this._calendarSource.disconnect(this._calendarSignalId);
            this._calendarSignalId = 0;
        }
        if (this._notifSettings && this._notifSettingsId) {
            this._notifSettings.disconnect(this._notifSettingsId);
            this._notifSettingsId = 0;
        }
        this._traySignalIds.forEach(id => Main.messageTray.disconnect(id));
        this._traySignalIds = [];
    }
};

Signals.addSignalMethods(SystemServices.prototype);
