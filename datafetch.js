import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import { debugLog } from './debug.js';

const LRC_TIMESTAMP_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const LRC_META_RE = /^\[(ar|ti|al|by|offset|re|ve|length):/i;

function _parseLyricsText(raw) {
    if (!raw || typeof raw !== 'string')
        return null;

    const syncedLines = [];
    const plainLines = [];
    let offsetUsec = 0;

    for (const rawLine of raw.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;

        const offsetMatch = trimmed.match(LRC_OFFSET_RE);
        if (offsetMatch) {
            offsetUsec = parseInt(offsetMatch[1], 10) * 1000;
            continue;
        }
        if (LRC_META_RE.test(trimmed))
            continue;

        LRC_TIMESTAMP_RE.lastIndex = 0;
        const times = [];
        let match;
        while ((match = LRC_TIMESTAMP_RE.exec(trimmed)) !== null) {
            const mins = parseInt(match[1], 10);
            const secs = parseInt(match[2], 10);
            const fracStr = match[3] || '0';
            const fracMs = fracStr.length === 1
                ? parseInt(fracStr, 10) * 100
                : fracStr.length === 2
                    ? parseInt(fracStr, 10) * 10
                    : parseInt(fracStr, 10);
            times.push((mins * 60 + secs) * 1_000_000 + fracMs * 1000);
        }

        const text = trimmed.replace(LRC_TIMESTAMP_RE, '').trim();
        if (times.length > 0) {
            if (text) {
                for (const timeUsec of times)
                    syncedLines.push({ timeUsec: Math.max(0, timeUsec - offsetUsec), text });
            }
        } else {
            plainLines.push({ timeUsec: -1, text: trimmed });
        }
    }

    if (syncedLines.length > 0) {
        syncedLines.sort((a, b) => a.timeUsec - b.timeUsec);
        return { synced: true, lines: syncedLines };
    }
    if (plainLines.length > 0)
        return { synced: false, lines: plainLines };
    return null;
}

function _cleanTitleForLookup(title) {
    return (title || '')
        .replace(/\s*[\(\[](?:official|lyric|lyrics|audio|video|mv|m\/v|hd|4k|visualizer|remaster(?:ed)?|feat\.?|ft\.?|with\s|explicit|clean|live|acoustic|version).*?[\)\]]/gi, '')
        .replace(/\s*-\s*(?:official|lyric|audio|video).*$/i, '')
        .trim();
}

function _cleanArtistForLookup(artist) {
    return (artist || '')
        .replace(/\s*-\s*Topic$/i, '')
        .replace(/\s*VEVO$/i, '')
        .split(/,|&|•|\bfeat\.?\b|\bft\.?\b|\bx\b/i)[0]
        .trim();
}

export class LyricsFetcher {
    constructor() {
        this._session = new Soup.Session({
            timeout: 8,
            user_agent: 'NowPlay-GNOME-Extension/5.0',
        });
        this._cache = new Map();
        this._cancellable = null;
    }

    destroy() {
        this.cancel();
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        this._cache.clear();
    }

    cancel() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
    }

    async fetch(player) {
        this.cancel();
        if (!player || !player.title || player.title === 'Unknown')
            return null;

        const key = `${player.title}\n${player.artist || ''}\n${player.album || ''}\n${Math.round((player.trackLen || 0) / 1_000_000)}`;
        if (this._cache.has(key))
            return this._cache.get(key);

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        // 1. Direct MPRIS metadata lyrics (xesam:asText / lyrics)
        const mprisParsed = _parseLyricsText(player.lyricsText);
        if (mprisParsed)
            return this._remember(key, mprisParsed);

        // 2. Local .lrc sidecar file next to file:// audio track
        const localParsed = await this._tryLocalLrc(player.url, cancellable);
        if (cancellable.is_cancelled()) return null;
        if (localParsed)
            return this._remember(key, localParsed);

        // 3. LRCLIB lookup (synced preferred, plain fallback)
        const webParsed = await this._tryLrclib(player, cancellable);
        if (cancellable.is_cancelled()) return null;
        if (webParsed?.synced)
            return this._remember(key, webParsed);

        // 4. NetEase synced-LRC fallback when LRCLIB only has plain lyrics or nothing
        const neteaseParsed = await this._tryNetease(player, cancellable);
        if (cancellable.is_cancelled()) return null;
        if (neteaseParsed?.synced)
            return this._remember(key, neteaseParsed);

        // Only cache found lyrics so transient failures can be retried.
        if (webParsed)
            return this._remember(key, webParsed);
        return null;
    }

    _remember(key, value) {
        if (this._cache.size >= 50) {
            const oldest = this._cache.keys().next().value;
            this._cache.delete(oldest);
        }
        this._cache.set(key, value);
        return value;
    }

    _tryLocalLrc(url, cancellable) {
        if (!url || !url.startsWith('file://'))
            return Promise.resolve(null);

        const lrcUrl = url.replace(/\.[^./?#]+($|[?#])/, '.lrc$1');
        if (lrcUrl === url)
            return Promise.resolve(null);

        let file = null;
        try {
            file = Gio.File.new_for_uri(lrcUrl);
        } catch (_e) {
            return Promise.resolve(null);
        }

        return new Promise(resolve => {
            file.load_contents_async(cancellable, (f, res) => {
                if (cancellable.is_cancelled()) {
                    resolve(null);
                    return;
                }
                try {
                    const [ok, bytes] = f.load_contents_finish(res);
                    if (ok && bytes) {
                        const text = new TextDecoder('utf-8').decode(bytes);
                        resolve(_parseLyricsText(text));
                        return;
                    }
                } catch (_e) {}
                resolve(null);
            });
        });
    }

    async _tryLrclib(player, cancellable) {
        if (!this._session) return null;

        let rawTitle = player.title || '';
        let primaryArtist = _cleanArtistForLookup(player.artist);
        if (!primaryArtist && rawTitle.includes(' - ')) {
            const [left, ...rest] = rawTitle.split(' - ');
            primaryArtist = _cleanArtistForLookup(left);
            rawTitle = rest.join(' - ').trim();
        }
        const cleanTitle = _cleanTitleForLookup(rawTitle) || rawTitle;
        const durationSec = player.trackLen > 0 ? Math.round(player.trackLen / 1_000_000) : 0;

        // 1. Exact /api/get when we have title + artist
        if (primaryArtist) {
            const params = [
                `track_name=${encodeURIComponent(cleanTitle)}`,
                `artist_name=${encodeURIComponent(primaryArtist)}`,
            ];
            if (player.album)
                params.push(`album_name=${encodeURIComponent(player.album)}`);
            if (durationSec > 0)
                params.push(`duration=${durationSec}`);

            const exact = await this._getJson(`https://lrclib.net/api/get?${params.join('&')}`, cancellable);
            if (cancellable.is_cancelled()) return null;
            const parsed = this._extractLrclibItem(exact);
            if (parsed) return parsed;
        }

        // 2. Structured /api/search with cleaned title + artist
        const searchParams = [`track_name=${encodeURIComponent(cleanTitle)}`];
        if (primaryArtist)
            searchParams.push(`artist_name=${encodeURIComponent(primaryArtist)}`);
        let results = await this._getJson(`https://lrclib.net/api/search?${searchParams.join('&')}`, cancellable);
        if (cancellable.is_cancelled()) return null;

        let best = this._pickBestLrclibResult(results, cleanTitle, primaryArtist, durationSec);
        if (best) return best;

        // 3. Broad /api/search?q= fallback (handles YouTube Music / non-standard tags)
        const q = primaryArtist ? `${cleanTitle} ${primaryArtist}` : cleanTitle;
        results = await this._getJson(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, cancellable);
        if (cancellable.is_cancelled()) return null;

        return this._pickBestLrclibResult(results, cleanTitle, primaryArtist, durationSec);
    }

    _pickBestLrclibResult(results, cleanTitle, primaryArtist, durationSec) {
        if (!Array.isArray(results) || results.length === 0)
            return null;

        const wantTitle = cleanTitle.toLowerCase();
        const wantArtist = (primaryArtist || '').toLowerCase();
        const variantRe = /\b(slowed|sped\s*up|remix|live|acoustic|karaoke|instrumental|cover)\b/i;
        const wantVariant = variantRe.test(wantTitle);

        const scoreItem = item => {
            let score = 0;
            if (item.syncedLyrics) score += 100;
            const t = (item.trackName || '').toLowerCase();
            const a = (item.artistName || '').toLowerCase();
            if (t === wantTitle) score += 40;
            else if (t.includes(wantTitle) || wantTitle.includes(t)) score += 20;
            if (wantArtist && (a === wantArtist || a.includes(wantArtist) || wantArtist.includes(a)))
                score += 35;
            if (!wantVariant && variantRe.test(t))
                score -= 35;
            if (durationSec > 0 && item.duration > 0) {
                const diff = Math.abs(item.duration - durationSec);
                if (diff <= 2) score += 45;
                else if (diff <= 5) score += 25;
                else if (diff <= 10) score += 5;
                else score -= Math.min(60, diff);
            }
            return score;
        };

        const scored = results
            .filter(item => item && !item.instrumental && (item.syncedLyrics || item.plainLyrics))
            .sort((a, b) => scoreItem(b) - scoreItem(a));

        return this._extractLrclibItem(scored[0]);
    }

    async _tryNetease(player, cancellable) {
        if (!this._session) return null;

        const cleanTitle = _cleanTitleForLookup(player.title) || player.title || '';
        const primaryArtist = _cleanArtistForLookup(player.artist);
        const durationSec = player.trackLen > 0 ? Math.round(player.trackLen / 1_000_000) : 0;
        const q = primaryArtist ? `${cleanTitle} ${primaryArtist}` : cleanTitle;
        if (!q) return null;

        const search = await this._getJson(
            `https://music.163.com/api/search/get?type=1&limit=5&s=${encodeURIComponent(q)}`,
            cancellable
        );
        if (cancellable.is_cancelled()) return null;

        const songs = search?.result?.songs;
        if (!Array.isArray(songs) || songs.length === 0)
            return null;

        const wantTitle = cleanTitle.toLowerCase();
        const wantArtist = primaryArtist.toLowerCase();
        const match = songs.find(song => {
            const name = (song.name || '').toLowerCase();
            const artists = (song.artists || []).map(a => (a.name || '').toLowerCase());
            const titleOk = name === wantTitle || name.includes(wantTitle) || wantTitle.includes(name);
            const artistOk = !wantArtist || artists.some(a => a.includes(wantArtist) || wantArtist.includes(a));
            const durOk = durationSec <= 0 || !song.duration
                || Math.abs(Math.round(song.duration / 1000) - durationSec) <= 6;
            return titleOk && artistOk && durOk;
        });
        if (!match?.id) return null;

        const lyricRes = await this._getJson(
            `https://music.163.com/api/song/lyric?id=${match.id}&lv=1`,
            cancellable
        );
        if (cancellable.is_cancelled()) return null;

        const parsed = _parseLyricsText(lyricRes?.lrc?.lyric);
        return parsed?.synced ? parsed : null;
    }

    _extractLrclibItem(item) {
        if (!item) return null;
        if (item.syncedLyrics) {
            const parsed = _parseLyricsText(item.syncedLyrics);
            if (parsed) return parsed;
        }
        if (item.plainLyrics) {
            const parsed = _parseLyricsText(item.plainLyrics);
            if (parsed) return parsed;
        }
        return null;
    }

    _getJson(url, cancellable) {
        return new Promise(resolve => {
            if (!this._session) {
                resolve(null);
                return;
            }
            const msg = Soup.Message.new('GET', url);
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
                if (cancellable.is_cancelled()) {
                    resolve(null);
                    return;
                }
                try {
                    const bytes = session.send_and_read_finish(res);
                    if (msg.get_status() !== Soup.Status.OK || !bytes) {
                        resolve(null);
                        return;
                    }
                    const text = new TextDecoder('utf-8').decode(bytes.get_data());
                    resolve(JSON.parse(text));
                } catch (_e) {
                    resolve(null);
                }
            });
        });
    }
}

export class MprisDataFetcher {
    constructor(onPlayersChanged = () => {}) {
        this._onPlayersChanged = onPlayersChanged;
        this._players = {};
        this._activePlayer = null;
        this._selectedPlayerName = null;
        this._dbusSubIds = [];
        this._enabled = false;
    }

    get activePlayerName() {
        return this._activePlayer;
    }

    get activePlayer() {
        return this._activePlayer ? this._players[this._activePlayer] : null;
    }

    get playersList() {
        return Object.values(this._players);
    }

    sendControl(method) {
        if (!this._activePlayer) return;

        this._sendControlTo(this._activePlayer, method);
    }

    seekTo(position, target) {
        const player = this.activePlayer;
        if (!player?.canSeek || !target || player.busName !== target.busName
            || player.trackId !== target.trackId || !Number.isFinite(position)
            || player.trackLen <= 0 || !GLib.Variant.is_object_path(player.trackId || '')
            || player.trackId === '/org/mpris/MediaPlayer2/TrackList/NoTrack')
            return Promise.resolve(false);

        const trackId = player.trackId;
        const bounded = Math.max(0, Math.min(player.trackLen - 1, Math.round(position)));
        return new Promise(resolve => {
            Gio.DBus.session.call(
                player.busName, '/org/mpris/MediaPlayer2',
                'org.mpris.MediaPlayer2.Player', 'SetPosition',
                new GLib.Variant('(ox)', [trackId, bounded]), null,
                Gio.DBusCallFlags.NONE, -1, null,
                (connection, result) => {
                    try {
                        connection.call_finish(result);
                        if (this.activePlayer !== player || player.trackId !== trackId) {
                            resolve(false);
                            return;
                        }
                        this._setPlayerPosition(player, bounded);
                        resolve(true);
                    } catch (_e) {
                        resolve(false);
                    }
                }
            );
        });
    }

    _sendControlTo(busName, method) {
        Gio.DBus.session.call(
            busName,
            '/org/mpris/MediaPlayer2',
            'org.mpris.MediaPlayer2.Player',
            method,
            null,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            () => {}
        );
    }

    // User choice wins over the automatic Playing > Paused selection while
    // the chosen player exists. Pass null to return to automatic.
    setSelectedPlayer(busName) {
        if (busName !== null && !this._players[busName])
            return;

        this._selectedPlayerName = busName;
        this._selectActivePlayer();

        // Picking a player from the dropdown auto-plays it when it's not
        // playing (Play on a player that can't play just errors harmlessly).
        // Not in _selectActivePlayer: every refresh would re-Play the chosen
        // player and the pause button would never stick.
        if (busName && this._players[busName].status !== 'Playing')
            this._sendControlTo(busName, 'Play');
    }

    async refreshActiveProgress() {
        if (!this._activePlayer)
            return null;

        const result = await this._dbusCall(
            this._activePlayer,
            'GetAll',
            GLib.Variant.new('(s)', ['org.mpris.MediaPlayer2.Player'])
        );
        const player = this.activePlayer;
        if (!player) return null;
        const props = result.deep_unpack()[0];
        const position = this._readPosition(props, player.position);
        const status = this._unpackValue(props.PlaybackStatus);

        if (status)
            player.status = status;

        this._setPlayerPosition(player, position);

        return { position, player };
    }

    enable() {
        this._enabled = true;
        this._scanPlayers();
        this._watchNameOwnerChanges();
    }

    disable() {
        this._enabled = false;

        for (const id of this._dbusSubIds)
            Gio.DBus.session.signal_unsubscribe(id);

        this._dbusSubIds = [];
        this._players = {};
        this._activePlayer = null;
        this._selectedPlayerName = null;
    }

    async _scanPlayers() {
        try {
            const result = await this._dbusCall('org.freedesktop.DBus', 'ListNames', null);
            const [names] = result.deep_unpack();

            for (const name of names) {
                if (!this._enabled) return;

                if (name.startsWith('org.mpris.MediaPlayer2.'))
                    this._onPlayerAppeared(name);
            }
        } catch (e) {
            debugLog(`scan error: ${e}`);
        }
    }

    _watchNameOwnerChanges() {
        const id = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _sig, params) => {
                if (!this._enabled) return;

                const [name, oldOwner, newOwner] = params.deep_unpack();
                if (!name.startsWith('org.mpris.MediaPlayer2.')) return;

                if (newOwner && !oldOwner)
                    this._onPlayerAppeared(name);
                else if (!newOwner && oldOwner)
                    this._onPlayerVanished(name);
            }
        );
        this._dbusSubIds.push(id);
    }

    async _onPlayerAppeared(busName) {
        if (!this._enabled) return;
        if (this._players[busName]) return;

        this._players[busName] = {
            busName,
            status: 'Stopped',
            title: '',
            artist: '',
            artUrl: null,
            trackId: null,
            trackLen: 0,
            canSeek: false,
            position: 0,
            positionUpdatedAt: 0,
            appIconName: null,
        };

        const subId = Gio.DBus.session.signal_subscribe(
            busName,
            'org.freedesktop.DBus.Properties',
            'PropertiesChanged',
            '/org/mpris/MediaPlayer2',
            null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _sig, params) => {
                const [iface] = params.deep_unpack();
                if (iface === 'org.mpris.MediaPlayer2.Player')
                    this._refreshPlayer(busName);
            }
        );
        this._dbusSubIds.push(subId);

        await this._refreshPlayer(busName);
        await this._fetchAppInfo(busName);
    }

    _onPlayerVanished(busName) {
        if (!this._enabled) return;

        delete this._players[busName];

        if (this._activePlayer === busName)
            this._activePlayer = null;

        this._selectActivePlayer();
    }

    async _refreshPlayer(busName) {
        if (!this._enabled) return;

        try {
            const result = await this._dbusCall(
                busName,
                'GetAll',
                GLib.Variant.new('(s)', ['org.mpris.MediaPlayer2.Player'])
            );
            const props = result.deep_unpack()[0];
            const status = this._unpackValue(props.PlaybackStatus) || 'Stopped';
            const metadata = this._unpackValue(props.Metadata) || {};
            const title = this._unpackValue(metadata['xesam:title']) || 'Unknown';
            let artist = this._unpackValue(metadata['xesam:artist']) || '';

            if (Array.isArray(artist))
                artist = artist.join(', ');

            const player = this._players[busName];
            if (!this._enabled) return;

            if (player) {
                player.status = status;
                player.title = title;
                player.artist = artist;
                player.album = this._unpackValue(metadata['xesam:album']) || '';
                player.url = this._unpackValue(metadata['xesam:url']) || null;
                player.lyricsText = this._unpackValue(metadata['xesam:asText'])
                    || this._unpackValue(metadata['mpris:lyrics'])
                    || this._unpackValue(metadata['lyrics'])
                    || null;
                player.artUrl = this._unpackValue(metadata['mpris:artUrl']) || null;
                player.trackId = this._unpackValue(metadata['mpris:trackid']) || null;
                player.trackLen = this._unpackValue(metadata['mpris:length']) || 0;
                player.canSeek = this._unpackValue(props.CanSeek) === true
                    && this._unpackValue(props.CanControl) !== false;
                this._setPlayerPosition(player, this._readPosition(props, player.position));
            }

            this._selectActivePlayer();
        } catch (_e) {
            // The player can disappear while GNOME Shell is asking it for properties.
        }
    }

    async _fetchAppInfo(busName) {
        if (!this._enabled) return;

        // Get DesktopEntry from the root org.mpris.MediaPlayer2 interface.
        // This maps to the .desktop file name (e.g. 'spotify', 'firefox')
        // and works as a system icon name for the app badge.
        try {
            const result = await this._dbusCall(
                busName,
                'Get',
                GLib.Variant.new('(ss)', ['org.mpris.MediaPlayer2', 'DesktopEntry'])
            );
            const player = this._players[busName];
            if (!player) return;
            const entry = this._unpackValue(result.deep_unpack()[0]);
            if (entry && typeof entry === 'string')
                player.appIconName = this._resolveAppIconName(entry);
        } catch (_e) {
            // Fallback: extract app name from the bus name itself
            // e.g. org.mpris.MediaPlayer2.spotify -> spotify
            const player = this._players[busName];
            if (!player) return;
            const match = busName.match(/org\.mpris\.MediaPlayer2\.(.+)/);
            if (match) {
                // Firefox-family players add an instance marker
                // (firefox.instance_1_91) that isn't part of the app name.
                const name = match[1].replace(/\.instance_\d+$/, '');
                player.appIconName = this._resolveAppIconName(name);
            }
        }
    }

    // DesktopEntry can be a flatpak-style ID (e.g. org.mozilla.firefox)
    // whose icon lives in the theme under a different name (firefox), or a
    // short name (zen) whose desktop file is a flatpak ID
    // (app.zen_browser.zen). Resolve via the .desktop file's Icon key,
    // scanning app-info dirs for a matching ID, then fall back to the last
    // dotted segment.
    _resolveAppIconName(entry) {
        // Search installed desktop entries directly. This also handles
        // Flatpak IDs and avoids the DesktopAppInfo.new() path, which throws
        // on GNOME 51 for some entries.
        for (const appInfo of Gio.AppInfo.get_all()) {
            const id = appInfo.get_id() || '';
            if (id !== `${entry}.desktop` && !id.endsWith(`${entry}.desktop`))
                continue;

            try {
                const names = appInfo.get_icon().get_names();
                if (names.length)
                    return names[0];
            } catch (_e) {}
            break;
        }

        return entry.split('.').pop() || entry;
    }

    _selectActivePlayer() {
        let playing = null;
        let paused = null;

        for (const [name, info] of Object.entries(this._players)) {
            if (info.status === 'Playing')
                playing = name;
            else if (info.status === 'Paused')
                paused = name;
        }

        const selected = this._selectedPlayerName && this._players[this._selectedPlayerName]
            ? this._selectedPlayerName
            : null;

        this._activePlayer = selected || playing || paused || null;
        this._onPlayersChanged(this.activePlayer, this.playersList);

        // With a manual choice active, once the chosen player is actually
        // playing, pause every other player that is still playing. (The
        // paused players' own refreshes re-enter here, but their status is
        // no longer Playing, so this settles after one round.)
        if (selected && this._players[selected].status === 'Playing') {
            for (const [name, info] of Object.entries(this._players)) {
                if (name !== selected && info.status === 'Playing')
                    this._sendControlTo(name, 'Pause');
            }
        }
    }

    _dbusCall(busName, method, params) {
        const returnTypes = {
            ListNames: '(as)',
            GetAll: '(a{sv})',
            Get: '(v)',
        };
        const returnType = returnTypes[method]
            ? GLib.VariantType.new(returnTypes[method])
            : null;

        return new Promise((resolve, reject) => {
            const objectPath = method === 'ListNames'
                ? '/org/freedesktop/DBus'
                : '/org/mpris/MediaPlayer2';
            const interfaceName = method === 'ListNames'
                ? 'org.freedesktop.DBus'
                : 'org.freedesktop.DBus.Properties';

            Gio.DBus.session.call(
                busName,
                objectPath,
                interfaceName,
                method,
                params || null,
                returnType,
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                }
            );
        });
    }

    _unpackValue(value) {
        return value && typeof value.deep_unpack === 'function'
            ? value.deep_unpack()
            : value;
    }

    _readPosition(props, fallback = 0) {
        if (!Object.prototype.hasOwnProperty.call(props, 'Position'))
            return fallback;

        return this._unpackValue(props.Position) || 0;
    }

    _setPlayerPosition(player, position) {
        player.position = position;
        player.positionUpdatedAt = GLib.get_monotonic_time();
    }
}
