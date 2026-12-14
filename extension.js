import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import GLib from 'gi://GLib';

import { MprisDataFetcher, LyricsFetcher } from './datafetch.js';
import { DinamicUi } from './ui.js';
import { initDebug, debugLog } from './debug.js';

export default class DinamicMediaPopup extends Extension {
    constructor(metadata) {
        super(metadata);
        this._data = null;
        this._lyrics = null;
        this._ui = null;
        this._positionTimer = 0;
    }

    enable() {
        initDebug();
        debugLog('enabling');

        this._lyrics = new LyricsFetcher();

        this._ui = new DinamicUi({
            uuid: this.uuid,
            name: this.metadata.name,
            settings: this.getSettings(),
            onOpenPopup: () => this._openPopup(),
            onRestorePopup: () => this._restorePopup(),
            onFetchLyrics: player => this._lyrics?.fetch(player),
            onControl: method => this._data?.sendControl(method),
            onSeek: (position, player) => this._data?.seekTo(position, player),
            onSelectPlayer: busName => this._data?.setSelectedPlayer(busName),
        });
        this._ui.enable();

        this._data = new MprisDataFetcher((player, players) => this._syncPlayer(player, players));
        this._data.enable();

        debugLog('enabled');
    }

    disable() {
        debugLog('disabling');

        this._stopPositionPolling();

        if (this._data) {
            this._data.disable();
            this._data = null;
        }

        if (this._lyrics) {
            this._lyrics.destroy();
            this._lyrics = null;
        }

        if (this._ui) {
            this._ui.disable();
            this._ui = null;
        }

        debugLog('disabled');
    }

    _syncPlayer(player, players) {
        if (!this._ui) return;

        this._ui.updateIndicator(player);

        if (!player) {
            this._stopPositionPolling();
            return;
        }

        if (this._ui.popupVisible)
            this._ui.buildPopupContent(player, players);
        if (this._ui.standbyVisible)
            this._ui.updateStandby(player);
    }

    _openPopup() {
        const player = this._data?.activePlayer;
        if (!player || !this._ui) return;

        this._ui.showPopup(player, this._data.playersList);
        this._startPositionPolling();
    }

    _restorePopup() {
        const player = this._data?.activePlayer;
        if (!player || !this._ui) return false;

        this._ui.showPopup(player, this._data.playersList, false);
        this._startPositionPolling();
        return true;
    }

    _startPositionPolling() {
        if (this._positionTimer) return;

        this._tick().catch(() => {});
        this._positionTimer = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            1,
            () => {
                this._tick().catch(() => {});
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopPositionPolling() {
        if (!this._positionTimer) return;

        GLib.source_remove(this._positionTimer);
        this._positionTimer = 0;
    }

    async _tick() {
        if (!this._data?.activePlayer || (!this._ui?.popupVisible && !this._ui?.standbyVisible)) {
            this._stopPositionPolling();
            return;
        }

        try {
            const progress = await this._data.refreshActiveProgress();
            if (!progress) return;

            this._ui.updateIndicator(progress.player);
            this._ui.updateProgress(progress.position, progress.player);
        } catch (_e) {
            // The player can vanish between timer ticks.
        }
    }
}
