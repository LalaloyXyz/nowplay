import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import St from 'gi://St';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Cairo from 'cairo';

import { debugLog } from './debug.js';

// Sample the desktop before redirecting the blur into a rounded surface.
// A ShaderEffect around Shell.BlurEffect would sample its empty offscreen
// buffer instead of the desktop. These nodes keep the original source.
const BackdropBlur = GObject.registerClass(
class NowPlayBackdropBlur extends Clutter.Effect {
    _init(radius) {
        super._init();
        this._radius = radius;
        this._context = global.stage.get_context
            ? global.stage.get_context().get_backend().get_cogl_context()
            : Clutter.get_default_backend().get_cogl_context();
        this._inputPipeline = Cogl.Pipeline.new(this._context);
        this._pipeline = Cogl.Pipeline.new(this._context);
        this._pipeline.add_snippet(Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
            'uniform float width; uniform float height; uniform float radius; uniform float opacity;',
            `vec2 size = vec2(width, height);
             vec2 p = cogl_tex_coord_in[0].st * size;
             float r = min(radius, min(width, height) * 0.5);
             vec2 q = abs(p - size * 0.5) - (size * 0.5 - vec2(r));
             float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
             cogl_color_out.rgb *= 0.95;
             cogl_color_out *= opacity * (1.0 - smoothstep(-0.5, 0.5, d));`));
        this._uniforms = Object.fromEntries(['width', 'height', 'radius', 'opacity']
            .map(name => [name, this._pipeline.get_uniform_location(name)]));
    }

    vfunc_set_actor(actor) {
        super.vfunc_set_actor(actor);
        if (!actor) {
            this._input = null;
            this._output = null;
            this._inputPipeline = null;
            this._pipeline = null;
            this._context = null;
        }
    }

    _createBuffer(width, height, pipeline) {
        const texture = Cogl.Texture2D.new_with_size(this._context, width, height);
        const framebuffer = Cogl.Offscreen.new_with_texture(texture);
        const projection = new Graphene.Matrix();
        projection.init_ortho(0, width, height, 0, 0, 1);
        framebuffer.set_projection_matrix(projection);
        pipeline.set_layer_texture(0, texture);
        return framebuffer;
    }

    vfunc_paint_node(node, context, _flags) {
        const actor = this.get_actor();
        const [width, height] = actor.get_size();
        const [x, y] = actor.get_transformed_position();
        const [transformedWidth, transformedHeight] = actor.get_transformed_size();
        const source = context.get_framebuffer();
        const view = actor.peek_stage_views().find(v => v.get_framebuffer() === source);
        const scale = view?.get_scale() ?? 1;
        // Offscreen screenshots use stage coordinates rather than a monitor origin.
        const layout = view?.layout ?? { x: 0, y: 0 };
        const sourceX = Math.floor((x - layout.x) * scale);
        const sourceY = Math.floor((y - layout.y) * scale);
        const pixelWidth = Math.ceil((x + transformedWidth - layout.x) * scale) - sourceX;
        const pixelHeight = Math.ceil((y + transformedHeight - layout.y) * scale) - sourceY;
        const copyX = Math.max(0, sourceX);
        const copyY = Math.max(0, sourceY);
        const copyWidth = Math.min(source.get_width(), sourceX + pixelWidth) - copyX;
        const copyHeight = Math.min(source.get_height(), sourceY + pixelHeight) - copyY;
        if (width <= 0 || height <= 0 || copyWidth <= 0 || copyHeight <= 0)
            return;

        if (this._width !== pixelWidth || this._height !== pixelHeight) {
            this._width = pixelWidth;
            this._height = pixelHeight;
            this._input = this._createBuffer(pixelWidth, pixelHeight, this._inputPipeline);
            this._output = this._createBuffer(pixelWidth, pixelHeight, this._pipeline);
        }
        for (const [name, value] of Object.entries({
            width, height,
            radius: this._radius * St.ThemeContext.get_for_stage(global.stage).scale_factor,
            opacity: actor.get_paint_opacity() / 255,
        }))
            this._pipeline.set_uniform_1f(this._uniforms[name], value);

        const rectangle = new Clutter.ActorBox({ x1: 0, y1: 0, x2: pixelWidth, y2: pixelHeight });
        const output = Clutter.LayerNode.new_to_framebuffer(this._output, this._pipeline);
        output.add_rectangle(new Clutter.ActorBox({ x1: 0, y1: 0, x2: width, y2: height }));
        node.add_child(output);

        const blur = Clutter.BlurNode.new(pixelWidth, pixelHeight, 96 * scale);
        blur.add_rectangle(rectangle);
        output.add_child(blur);

        const input = Clutter.LayerNode.new_to_framebuffer(this._input, this._inputPipeline);
        input.add_rectangle(rectangle);
        blur.add_child(input);
        const blit = Clutter.BlitNode.new(source);
        blit.add_blit_rectangle(copyX, copyY, copyX - sourceX, copyY - sourceY, copyWidth, copyHeight);
        input.add_child(blit);
    }
});

const CONFIG = {
    width: 520,
    height: 176,
    topMargin: 10,
    animDuration: 560,
    animCloseDuration: 300,
    animSpringDuration: 600,
    artFlipDuration: 250,
    autoCloseDelay: 3600,
    popupLeaveCloseDelay: 500,
};

const THEME = {
    border: 'rgba(255, 255, 255, 0.20)',
    highlight: 'rgba(255, 255, 255, 0.16)',
    accent: '#34d399',
    accentSoft: 'rgba(52, 211, 153, 0.18)',
    text: '#ffffff',
    mutedText: '#e0e3ed',
    dimText: '#b6bdcc',
    buttonBg: 'rgba(255, 255, 255, 0.075)',
    buttonBorder: 'rgba(255, 255, 255, 0.10)',
    radius: 42,
};

// Scales the art to fit `size` and cuts rounded corners directly in the
// pixel buffer (cairo isn't exposed to GJS on modern shells). St never
// clips children to border-radius, so the corners must be transparent.
function _roundArtPixbuf(pixbuf, size, radius) {
    const scale = Math.min(size / pixbuf.get_width(), size / pixbuf.get_height());
    const w = Math.max(1, Math.round(pixbuf.get_width() * scale));
    const h = Math.max(1, Math.round(pixbuf.get_height() * scale));
    const scaled = (w === pixbuf.get_width() && h === pixbuf.get_height())
        ? pixbuf
        : pixbuf.scale_simple(w, h, GdkPixbuf.InterpType.BILINEAR);

    const rgba = scaled.get_has_alpha()
        ? scaled
        : scaled.add_alpha(false, 0, 0, 0);

    const data = rgba.get_pixels(); // copy — the pixbuf is rebuilt below
    const stride = rgba.get_rowstride();
    const R = Math.min(radius, w / 2, h / 2);
    const hw = w / 2;
    const hh = h / 2;
    const cornerLimit = Math.ceil(R) + 1;
    const innerXMin = cornerLimit;
    const innerXMax = w - cornerLimit;
    const innerYMin = cornerLimit;
    const innerYMax = h - cornerLimit;

    // Only process pixels in the 4 corner squares; interior pixels always
    // have coverage = 1, cutting work by ~10x on large StandBy covers.
    for (let y = 0; y < h; y++) {
        if (y >= innerYMin && y < innerYMax)
            continue;
        const row = y * stride;
        const py = y + 0.5 - hh;
        const qy = Math.abs(py) - (hh - R);
        const ay = Math.max(qy, 0);
        for (let x = 0; x < w; x++) {
            if (x >= innerXMin && x < innerXMax) {
                x = innerXMax - 1;
                continue;
            }
            // Signed distance to the rounded rectangle, measured from the
            // pixel center; coverage = clamp(0.5 - d) gives a 1px AA edge.
            const px = x + 0.5 - hw;
            const qx = Math.abs(px) - (hw - R);
            const ax = Math.max(qx, 0);
            const d = Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - R;
            const coverage = Math.min(1, Math.max(0, 0.5 - d));
            data[row + x * 4 + 3] = Math.round(data[row + x * 4 + 3] * coverage);
        }
    }

    // The pixbuf keeps the GBytes alive, so rebuilding from the buffer is safe.
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(data),
        GdkPixbuf.Colorspace.RGB, true, 8, w, h, stride);
}

// Sample a small thumbnail and select its strongest color group. Favor
// colorful pixels so shadows and white lettering do not wash out the glow.
function _getArtworkGlow(pixbuf) {
    const sample = pixbuf.scale_simple(24, 24, GdkPixbuf.InterpType.BILINEAR);
    const pixels = sample.get_pixels();
    const stride = sample.get_rowstride();
    const channels = sample.get_n_channels();
    const groups = new Map();

    for (let y = 0; y < 24; y++) {
        for (let x = 0; x < 24; x++) {
            const offset = y * stride + x * channels;
            const [r, g, b] = pixels.slice(offset, offset + 3);
            const alpha = channels === 4 ? pixels[offset + 3] / 255 : 1;
            const peak = Math.max(r, g, b);
            if (!alpha || peak < 24) continue;

            const weight = alpha * (0.2 + (peak - Math.min(r, g, b)) / peak);
            const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
            const group = groups.get(key) || { weight: 0, r: 0, g: 0, b: 0 };
            group.weight += weight;
            group.r += r * weight;
            group.g += g * weight;
            group.b += b * weight;
            groups.set(key, group);
        }
    }

    const dominant = [...groups.values()].sort((a, b) => b.weight - a.weight)[0];
    if (!dominant) return null;

    const rgb = [dominant.r, dominant.g, dominant.b].map(c => c / dominant.weight);
    const gain = Math.max(1, Math.min(2.4, 200 / Math.max(...rgb)));
    return rgb.map(c => Math.round(Math.min(255, c * gain))).join(', ');
}

// Extract up to 3 distinct, vibrant RGB colors from the artwork so StandBy's
// ambient backdrop forms a rich multi-tone mesh instead of a single flat tint.
function _getArtworkPalette(pixbuf) {
    const sample = pixbuf.scale_simple(24, 24, GdkPixbuf.InterpType.BILINEAR);
    const pixels = sample.get_pixels();
    const stride = sample.get_rowstride();
    const channels = sample.get_n_channels();
    const groups = new Map();

    for (let y = 0; y < 24; y++) {
        for (let x = 0; x < 24; x++) {
            const offset = y * stride + x * channels;
            const [r, g, b] = pixels.slice(offset, offset + 3);
            const alpha = channels === 4 ? pixels[offset + 3] / 255 : 1;
            const peak = Math.max(r, g, b);
            const trough = Math.min(r, g, b);
            if (!alpha || peak < 24) continue;

            const sat = (peak - trough) / peak;
            const weight = alpha * (0.15 + sat * 1.4);
            const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
            const group = groups.get(key) || { weight: 0, r: 0, g: 0, b: 0 };
            group.weight += weight;
            group.r += r * weight;
            group.g += g * weight;
            group.b += b * weight;
            groups.set(key, group);
        }
    }

    const sorted = [...groups.values()]
        .sort((a, b) => b.weight - a.weight)
        .map(g => {
            const avg = [g.r / g.weight, g.g / g.weight, g.b / g.weight];
            const peak = Math.max(1, ...avg);
            const mean = (avg[0] + avg[1] + avg[2]) / 3;
            // Gently boost saturation and normalize brightness for lush dark-mode glow
            const boosted = avg.map(c => Math.max(0, mean + (c - mean) * 1.35));
            const gain = Math.max(0.85, Math.min(2.2, 215 / Math.max(1, ...boosted)));
            return boosted.map(c => Math.round(Math.min(255, c * gain)));
        });

    const picked = [];
    for (const rgb of sorted) {
        const distinct = picked.every(p =>
            Math.hypot(p[0] - rgb[0], p[1] - rgb[1], p[2] - rgb[2]) > 68);
        if (distinct) {
            picked.push(rgb);
            if (picked.length === 3) break;
        }
    }

    if (picked.length === 0)
        return [[88, 128, 210], [52, 76, 140], [118, 86, 175]];
    while (picked.length < 3) {
        const base = picked[0];
        const shift = picked.length === 1 ? [0.78, 0.88, 1.12] : [1.10, 0.80, 0.92];
        picked.push(base.map((c, i) => Math.round(Math.min(255, Math.max(24, c * shift[i])))));
    }
    return picked;
}

// Player display name for the selector: clean short app name from Flatpak ID,
// icon name, or MPRIS bus name (e.g. 'app.zen_browser.zen' -> 'Zen').
function _prettyPlayerName(player) {
    let raw = player.appIconName
        || (player.busName || '').replace(/^org\.mpris\.MediaPlayer2\./, '').replace(/\.instance_\d+$/, '');
    if (!raw) return 'Unknown Player';
    if (raw.includes('.')) {
        const parts = raw.split('.').filter(Boolean);
        raw = parts[parts.length - 1];
        if (raw.toLowerCase() === 'client' && parts.length >= 2)
            raw = parts[parts.length - 2];
    }
    raw = raw.replace(/[-_]?browser$/i, '').replace(/[-_]+/g, ' ').trim();
    if (!raw) return 'Unknown Player';
    return raw.charAt(0).toUpperCase() + raw.slice(1);
}

// Real-time 5-band audio spectrum analyzer using PipeWire/PulseAudio's
// default output monitor via `parec`. Runs out-of-process so it can never
// block or crash GNOME Shell, and falls back gracefully if unavailable.
const AUDIO_SAMPLE_RATE = 8000;
const AUDIO_FRAME_SAMPLES = 256;
const AUDIO_BAND_FREQS = [
    [75, 115],     // sub-bass
    [190, 290],    // bass
    [480, 750],    // mid / vocals
    [1200, 1750],  // upper-mid
    [2400, 3200],  // treble
];
const AUDIO_BAND_WEIGHTS = [0.75, 0.95, 1.25, 1.65, 2.20];
const AUDIO_HANN_WINDOW = Float32Array.from({ length: AUDIO_FRAME_SAMPLES },
    (_v, i) => 0.5 * (1 - Math.cos((2 * Math.PI * i) / (AUDIO_FRAME_SAMPLES - 1))));
const AUDIO_GOERTZEL_COEFFS = AUDIO_BAND_FREQS.map(freqs =>
    freqs.map(f => 2 * Math.cos((2 * Math.PI * f) / AUDIO_SAMPLE_RATE)));

class AudioVisualizer {
    constructor(onLevels, onUnavailable) {
        this._onLevels = onLevels;
        this._onUnavailable = onUnavailable;
        this._proc = null;
        this._stdout = null;
        this._cancellable = null;
        this._running = false;
        this._levels = [0.22, 0.22, 0.22, 0.22, 0.22];
        this._raw = new Float32Array(AUDIO_BAND_FREQS.length);
        this._peak = 0.08;
        this._samples = new Float32Array(AUDIO_FRAME_SAMPLES);
        this._sampleOffset = 0;
        this._pendingByte = -1;
    }

    get running() {
        return this._running;
    }

    start() {
        if (this._running) return true;

        try {
            this._proc = Gio.Subprocess.new(
                [
                    'parec',
                    '--device=@DEFAULT_MONITOR@',
                    '--format=s16le',
                    `--rate=${AUDIO_SAMPLE_RATE}`,
                    '--channels=1',
                    '--latency-msec=25',
                ],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch (_e) {
            this._onUnavailable?.();
            return false;
        }

        this._running = true;
        this._sampleOffset = 0;
        this._pendingByte = -1;
        this._peak = 0.08;
        this._cancellable = new Gio.Cancellable();
        this._stdout = this._proc.get_stdout_pipe();
        this._readChunk();
        return true;
    }

    stop() {
        if (!this._running && !this._proc) return;

        this._running = false;
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._stdout) {
            try {
                this._stdout.close(null);
            } catch (_e) {}
            this._stdout = null;
        }
        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch (_e) {}
            this._proc = null;
        }
        this._sampleOffset = 0;
        this._pendingByte = -1;
    }

    _readChunk() {
        if (!this._running || !this._stdout || !this._cancellable) return;

        const stream = this._stdout;
        const cancellable = this._cancellable;
        stream.read_bytes_async(AUDIO_FRAME_SAMPLES * 2, GLib.PRIORITY_DEFAULT, cancellable, (_s, res) => {
            if (!this._running || cancellable.is_cancelled()) return;

            let bytes = null;
            try {
                bytes = stream.read_bytes_finish(res);
            } catch (_e) {
                this.stop();
                this._onUnavailable?.();
                return;
            }

            const data = bytes?.get_data();
            if (!data || data.length === 0) {
                this.stop();
                this._onUnavailable?.();
                return;
            }

            this._processBytes(data);
            this._readChunk();
        });
    }

    _processBytes(data) {
        let i = 0;
        if (this._pendingByte >= 0 && data.length > 0) {
            let val = this._pendingByte | (data[0] << 8);
            if (val >= 0x8000) val -= 0x10000;
            this._samples[this._sampleOffset++] = val / 32768;
            this._pendingByte = -1;
            i = 1;
        }

        const end = data.length - 1;
        while (i < end) {
            let val = data[i] | (data[i + 1] << 8);
            if (val >= 0x8000) val -= 0x10000;
            this._samples[this._sampleOffset++] = val / 32768;
            i += 2;

            if (this._sampleOffset >= AUDIO_FRAME_SAMPLES) {
                this._analyzeFrame();
                this._sampleOffset = 0;
            }
        }

        if (i === end)
            this._pendingByte = data[end];
    }

    _analyzeFrame() {
        const samples = this._samples;
        const raw = this._raw;
        let frameMax = 0;

        for (let b = 0; b < AUDIO_GOERTZEL_COEFFS.length; b++) {
            const coeffs = AUDIO_GOERTZEL_COEFFS[b];
            let bandMag = 0;

            for (let k = 0; k < coeffs.length; k++) {
                const coeff = coeffs[k];
                let s1 = 0;
                let s2 = 0;
                for (let n = 0; n < AUDIO_FRAME_SAMPLES; n++) {
                    const s0 = samples[n] * AUDIO_HANN_WINDOW[n] + coeff * s1 - s2;
                    s2 = s1;
                    s1 = s0;
                }
                const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
                bandMag += Math.sqrt(power) / AUDIO_FRAME_SAMPLES;
            }

            const weighted = (bandMag / coeffs.length) * AUDIO_BAND_WEIGHTS[b];
            raw[b] = weighted;
            if (weighted > frameMax)
                frameMax = weighted;
        }

        // Fast-attack, slow-decay auto-gain keeps both quiet and loud tracks lively.
        this._peak = frameMax > this._peak
            ? this._peak * 0.55 + frameMax * 0.45
            : Math.max(0.035, this._peak * 0.985);

        const norm = Math.max(0.035, this._peak);
        for (let b = 0; b < raw.length; b++) {
            const normalized = Math.min(1, Math.pow(raw[b] / norm, 0.72));
            const target = 0.26 + normalized * 0.74;
            const prev = this._levels[b];
            const alpha = target > prev ? 0.68 : 0.26;
            this._levels[b] = prev + (target - prev) * alpha;
        }

        this._onLevels(this._levels);
    }
}

export class DinamicUi {
    constructor({ uuid, name, settings, onOpenPopup, onRestorePopup, onFetchLyrics, onControl, onSeek, onSelectPlayer }) {
        this._uuid = uuid;
        this._name = name;
        this._onOpenPopup = onOpenPopup;
        this._onRestorePopup = onRestorePopup;
        this._onFetchLyrics = onFetchLyrics;
        this._onControl = onControl;
        this._onSeek = onSeek;
        this._onSelectPlayer = onSelectPlayer;
        this._settings = settings;
        this._settingsChangedId = 0;
        this._monitorsChangedId = 0;
        this._hoverPreview = null;
        this._pointerInHoverArea = false;
        this._stagePointerHandler = null;
        this._popup = null;
        this._popupHandler = null;
        this._closeTimer = 0;
        this._popupVisible = false;
        this._popupPressed = false;
        this._popupDragStart = null;
        this._clickWave = null;
        this._clickWaveLayer = null;
        this._artFrame = null;
        this._artFlip = null;
        this._artTrack = null;
        this._artContent = null;
        this._artReady = false;
        this._artFlipDirection = 1;
        this._progressOuter = null;
        this._progressPlayer = null;
        this._seekDrag = null;
        this._progressFill = null;
        this._progressColor = null;
        this._progressThumb = null;
        this._currentTimeLabel = null;
        this._totalTimeLabel = null;
        this._playPauseIcon = null;
        this._eqTimers = [];
        this._eqActive = false;
        this._eqBars = null;
        this._eqPlaying = false;
        this._menuEqTimers = [];
        this._playerPill = null;
        this._playerPillContent = null;
        this._playerPillArrow = null;
        this._playerMenu = null;
        this._playerMenuOpen = false;
        this._playerGrab = null;
        this._playerSelected = false;
        this._standby = null;
        this._standbyVisible = false;
        this._standbyClockTimer = 0;
        this._interfaceSettings = null;
        this._clockFormatChangedId = 0;
        this._standbyLyricsTimer = 0;
        this._standbyStageKeyHandler = 0;
        this._standbyEqTimers = [];
        this._standbyEqActive = false;
        this._standbyEqBars = null;
        this._standbyEqPlaying = false;
        this._standbySeekDrag = null;
        this._standbyRefs = null;
        this._audioAvailable = true;
        this._audioVisualizer = new AudioVisualizer(
            levels => this._applyAudioLevels(levels),
            () => {
                this._audioAvailable = false;
                this._startFallbackEqAnimations();
            }
        );
    }

    get popupVisible() {
        return this._popupVisible;
    }

    get standbyVisible() {
        return this._standbyVisible;
    }

    enable() {
        this._hoverPreview = new St.Widget({
            style: 'background-color: rgba(89, 183, 255, 0.18); border: 2px solid rgba(168, 220, 255, 0.9); border-radius: 8px;',
            reactive: false,
            opacity: 0,
        });
        Main.layoutManager.addChrome(this._hoverPreview, { trackFullscreen: true });
        this._settingsChangedId = this._settings.connect('changed', () => this._updateHoverArea());
        this._interfaceSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        this._clockFormatChangedId = this._interfaceSettings.connect(
            'changed::clock-format', () => this._updateStandbyClock());
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => this._updateHoverArea());
        this._updateHoverArea();

        // Observe coordinates without an input-catching actor, so clicks
        // still reach the panel or application underneath the invisible area.
        this._stagePointerHandler = global.stage.connect('captured-event',
            (_actor, event) => {
                const type = event.type();
                if (type !== Clutter.EventType.MOTION && type !== Clutter.EventType.TOUCH_BEGIN)
                    return Clutter.EVENT_PROPAGATE;

                const area = this._getHoverArea();
                if (!area || this._standbyVisible || Main.overview.visible
                    || global.display.get_monitor_in_fullscreen(area.monitor.index))
                    return Clutter.EVENT_PROPAGATE;

                const [x, y] = event.get_coords();
                const inside = x >= area.x && x < area.x + area.width
                    && y >= area.y && y < area.y + area.height;
                if (inside) {
                    this._clearCloseTimer();
                    if (!this._pointerInHoverArea || !this._popupVisible)
                        this._onOpenPopup();
                } else if ((this._pointerInHoverArea || (this._popupVisible && !this._closeTimer))
                    && !this._popupPressed && !this._seekDrag && !this._playerMenuOpen
                    && !this._pointerInsidePopup(event) && !this._pointerInsidePlayerPill()) {
                    this._scheduleClose(CONFIG.popupLeaveCloseDelay);
                }
                this._pointerInHoverArea = inside;
                return Clutter.EVENT_PROPAGATE;
            });
    }

    disable() {
        this._audioVisualizer.stop();
        this.destroyPopup(false);
        this.closeStandby(false, false);
        if (this._stagePointerHandler) {
            global.stage.disconnect(this._stagePointerHandler);
            this._stagePointerHandler = null;
        }
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        if (this._clockFormatChangedId && this._interfaceSettings) {
            this._interfaceSettings.disconnect(this._clockFormatChangedId);
            this._clockFormatChangedId = 0;
        }
        this._interfaceSettings = null;
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._hoverPreview) {
            Main.layoutManager.removeChrome(this._hoverPreview);
            this._hoverPreview.destroy();
            this._hoverPreview = null;
        }
        this._settings = null;
    }

    _getHoverArea() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor) return null;
        const width = Math.min(monitor.width, this._settings.get_int('hover-area-width'));
        const height = Math.min(monitor.height, this._settings.get_int('hover-area-height'));
        return {
            monitor, width, height,
            x: monitor.x + Math.round((monitor.width - width) * this._settings.get_double('hover-area-x') / 100),
            y: monitor.y + Math.round((monitor.height - height) * this._settings.get_double('hover-area-y') / 100),
        };
    }

    _updateHoverArea() {
        const area = this._getHoverArea();
        this._pointerInHoverArea = false;
        this._hoverPreview.opacity = area && this._settings.get_boolean('show-hover-area') ? 255 : 0;
        if (!area) return;
        this._hoverPreview.set_position(area.x, area.y);
        this._hoverPreview.set_size(area.width, area.height);
        if (this._popupVisible) {
            this._popup.set_position(...this._getPopupPosition());
            this._placePlayerPill();
        }
        if (this._standbyVisible && this._standby) {
            this._standby.set_position(area.monitor.x, area.monitor.y);
            this._standby.set_size(area.monitor.width, area.monitor.height);
        }
    }

    updateIndicator(player) {
        if (!player) {
            this.destroyPopup();
            this.closeStandby(true, false);
        }
    }

    togglePopup(player) {
        if (!player) return;

        if (this._popupVisible)
            this.destroyPopup();
        else
            this.showPopup(player);
    }

    showPopup(player, players, animate = true) {
        if (!player || this._popupVisible || !this._getHoverArea()) return;
        if (this._popup)
            this._removePopup();

        this._popup = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'dinamic-popup dinamic-popup-custom',
            style: this._getPopupStyle(),
            reactive: true,
            can_focus: true,
            track_hover: true,
        });

        Main.layoutManager.addChrome(this._popup, { trackFullscreen: true });
        this.buildPopupContent(player, players);

        this._popupHandler = this._popup;
        this._popup.connectObject(
            'captured-event', (_actor, event) => {
                const type = event.type();
                if ((type === Clutter.EventType.BUTTON_PRESS && event.get_button() === 1)
                    || type === Clutter.EventType.TOUCH_BEGIN) {
                    const [x, y] = event.get_coords();
                    const [barX, barY] = this._progressOuter.get_transformed_position();
                    const [barWidth, barHeight] = this._progressOuter.get_transformed_size();
                    if (this._progressOuter.reactive && x >= barX && x <= barX + barWidth
                        && y >= barY && y <= barY + barHeight) {
                        this._seekDrag = { player: { ...this._progressPlayer }, position: 0 };
                        this._clearCloseTimer();
                        this._setThumbVisible(this._progressThumb, true);
                        this._updateSeek(event);
                        this._startClickWave(event);
                        return Clutter.EVENT_STOP;
                    }
                    this._animatePopupPress(true, event);
                    this._startClickWave(event);
                } else if ((type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1)
                    || type === Clutter.EventType.TOUCH_END
                    || type === Clutter.EventType.TOUCH_CANCEL) {
                    if (this._seekDrag) {
                        if (type !== Clutter.EventType.TOUCH_CANCEL)
                            this._updateSeek(event);
                        this._finishSeek(type !== Clutter.EventType.TOUCH_CANCEL);
                        return Clutter.EVENT_STOP;
                    }
                    this._animatePopupPress(false, event);
                } else if (type === Clutter.EventType.MOTION
                    || type === Clutter.EventType.TOUCH_UPDATE) {
                    if (this._seekDrag) {
                        this._updateSeek(event);
                        return Clutter.EVENT_STOP;
                    }
                    this._animatePopupDrag(event);
                }
                return Clutter.EVENT_PROPAGATE;
            },
            'key-press-event', (_actor, event) => {
                if (event.get_key_symbol() === Clutter.KEY_Escape) {
                    this.destroyPopup();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            },
            'enter-event', () => {
                this._clearCloseTimer();
                return Clutter.EVENT_PROPAGATE;
            },
            'leave-event', (_actor, event) => {
                if (this._pointerInsidePopup(event))
                    return Clutter.EVENT_PROPAGATE;
                if (this._popupPressed)
                    this._animatePopupPress(false, event);
                else if (!this._closeTimer && !this._seekDrag && !this._playerMenuOpen && !this._pointerInsidePlayerPill())
                    this._scheduleClose(CONFIG.popupLeaveCloseDelay);
                return Clutter.EVENT_PROPAGATE;
            },
            this._popupHandler,
        );
        this._popup.grab_key_focus();

        const [x, y] = this._getPopupPosition();
        this._popup.set_pivot_point(0.5, 0.5);
        this._popup.set_position(x, y);
        if (animate && CONFIG.animDuration > 0) {
            const origin = this._getPopupOriginTransform(x, y);
            this._popup.opacity = 0;
            this._popup.set_scale(origin.scaleX, origin.scaleY);
            this._popup.translation_x = origin.dx;
            this._popup.translation_y = origin.dy;

            const content = this._popup.get_last_child();
            content.opacity = 0;
            content.translation_y = -14;
            content.ease({
                opacity: 255,
                translation_y: 0,
                duration: 280,
                delay: 110,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });

            this._popup.ease({
                opacity: 255,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });

            // Stagger width and height easing for a fluid liquid-droplet morph
            // emerging directly out of the clock / hover area.
            this._popup.ease({
                scale_x: 1,
                translation_x: 0,
                duration: 460,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
            this._popup.ease({
                scale_y: 1,
                translation_y: 0,
                duration: 540,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        } else {
            this._popup.opacity = 255;
        }

        // The selector pill (if any) centers under the popup once the
        // popup has its final position.
        this._placePlayerPill();

        this._popupVisible = true;
        this._scheduleClose(CONFIG.autoCloseDelay);
    }

    _getPopupOriginTransform(popupX, popupY) {
        const area = this._getHoverArea();
        if (!area) {
            return {
                dx: 0,
                dy: -CONFIG.height * 0.5 - 16,
                scaleX: 0.24,
                scaleY: 0.14,
            };
        }
        const originCx = area.x + area.width / 2;
        const originCy = area.y + area.height / 2;
        const popupCx = popupX + CONFIG.width / 2;
        const popupCy = popupY + CONFIG.height / 2;
        return {
            dx: originCx - popupCx,
            dy: originCy - popupCy,
            scaleX: Math.max(0.20, Math.min(0.45, area.width / CONFIG.width)),
            scaleY: Math.max(0.10, Math.min(0.22, area.height / CONFIG.height)),
        };
    }

    _animatePopupPress(pressed, event = null) {
        if (!this._popup || !this._popupVisible || this._popupPressed === pressed)
            return;

        this._popupPressed = pressed;
        let offsetX = 0;
        let offsetY = 0;
        if (pressed) {
            this._clearCloseTimer();
            const [x, y] = event.get_coords();
            const [px, py] = this._popup.get_transformed_position();
            const [width, height] = this._popup.get_transformed_size();
            offsetX = Math.max(-0.5, Math.min(0.5, (x - px) / Math.max(1, width) - 0.5)) * 5;
            offsetY = Math.max(-0.5, Math.min(0.5, (y - py) / Math.max(1, height) - 0.5)) * 4;
            this._popupDragStart = { x, y, offsetX, offsetY };
        } else {
            this._popupDragStart = null;
            if (!this._pointerInsidePopup(event) && !this._playerMenuOpen)
                this._scheduleClose(CONFIG.animSpringDuration + CONFIG.popupLeaveCloseDelay);
        }

        this._popup.ease({
            scale_x: pressed ? 0.985 : 1,
            scale_y: pressed ? 0.97 : 1,
            translation_x: offsetX,
            translation_y: offsetY,
            duration: pressed ? 110 : CONFIG.animSpringDuration,
            mode: pressed ? Clutter.AnimationMode.EASE_OUT_QUAD : Clutter.AnimationMode.EASE_OUT_ELASTIC,
        });
    }

    _startClickWave(event) {
        if (!this._popupVisible || !this._clickWaveLayer || !St.Settings.get().enable_animations)
            return;

        this._clickWave?.timeline.stop();
        const [x, y] = event.get_coords();
        const [px, py] = this._popup.get_transformed_position();
        const [width, height] = this._popup.get_transformed_size();
        const timeline = new Clutter.Timeline({ actor: this._popup, duration: 560 });
        const wave = {
            x: (x - px) / Math.max(1, width) * this._popup.width,
            y: (y - py) / Math.max(1, height) * this._popup.height,
            progress: 0,
            timeline,
        };
        this._clickWave = wave;
        timeline.connect('new-frame', () => {
            wave.progress = timeline.get_progress();
            this._clickWaveLayer?.queue_repaint();
        });
        timeline.connect('completed', () => {
            if (this._clickWave !== wave) return;
            this._clickWave = null;
            this._clickWaveLayer?.queue_repaint();
        });
        timeline.start();
    }

    _drawClickWave(area) {
        const cr = area.get_context();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);
        const wave = this._clickWave;
        if (wave) {
            const [width, height] = area.get_surface_size();
            const radius = Math.min(THEME.radius * St.ThemeContext.get_for_stage(global.stage).scale_factor,
                width / 2, height / 2);
            cr.arc(width - radius, radius, radius, -Math.PI / 2, 0);
            cr.arc(width - radius, height - radius, radius, 0, Math.PI / 2);
            cr.arc(radius, height - radius, radius, Math.PI / 2, Math.PI);
            cr.arc(radius, radius, radius, Math.PI, Math.PI * 1.5);
            cr.closePath();
            cr.clip();

            const extent = Math.hypot(Math.max(wave.x, width - wave.x), Math.max(wave.y, height - wave.y));
            const spread = 8 + extent * (1 - (1 - wave.progress) ** 2);
            const fade = (1 - wave.progress) ** 2;
            const gradient = new Cairo.RadialGradient(wave.x, wave.y, 0, wave.x, wave.y, spread);
            gradient.addColorStopRGBA(0, 1, 1, 1, 0.06 * fade);
            gradient.addColorStopRGBA(0.55, 1, 1, 1, 0.02 * fade);
            gradient.addColorStopRGBA(0.82, 1, 1, 1, 0.18 * fade);
            gradient.addColorStopRGBA(1, 1, 1, 1, 0);
            cr.setSource(gradient);
            cr.paint();
        }
        cr.$dispose();
    }

    _animatePopupDrag(event) {
        if (!this._popupVisible || !this._popupPressed || !this._popupDragStart)
            return;

        if (!this._pointerInsidePopup(event)) {
            this._animatePopupPress(false, event);
            return;
        }

        const [x, y] = event.get_coords();
        const start = this._popupDragStart;
        const pullX = Math.tanh((x - start.x) / 90);
        const pullY = Math.tanh((y - start.y) / 80);
        if (!start.dragging) {
            // Take over the visible pose, including an unfinished press or
            // spring return, rather than snapping to the pressed pose.
            start.offsetX = this._popup.translation_x;
            start.offsetY = this._popup.translation_y;
            start.scaleX = this._popup.scale_x;
            start.scaleY = this._popup.scale_y;
            for (const property of ['translation-x', 'translation-y', 'scale-x', 'scale-y'])
                this._popup.remove_transition(property);
            start.dragging = true;
        }

        // Follow input directly; restarting an ease on every motion makes
        // the card lag behind the pointer. Animate only the release.
        this._popup.set({
            translation_x: Math.max(-22, Math.min(22, start.offsetX + pullX * 18)),
            translation_y: Math.max(-18, Math.min(18, start.offsetY + pullY * 14)),
            scale_x: Math.max(0.96, Math.min(1.025, start.scaleX + Math.abs(pullX) * 0.025 - Math.abs(pullY) * 0.010)),
            scale_y: Math.max(0.94, Math.min(1.015, start.scaleY + Math.abs(pullY) * 0.035 - Math.abs(pullX) * 0.008)),
        });
    }

    destroyPopup(animate = true) {
        if (!this._popup) return;

        this._seekDrag = null;
        this._popupPressed = false;
        this._popupDragStart = null;
        this._clickWave?.timeline.stop();
        this._clickWave = null;
        this._clickWaveLayer?.queue_repaint();
        this._destroyPlayerMenu();
        this._destroyPlayerPill(animate);
        this._clearCloseTimer();
        this._clearEqAnimation();

        if (this._popupHandler) {
            this._popup.disconnectObject(this._popupHandler);
            this._popupHandler = null;
        }

        if (animate && CONFIG.animCloseDuration > 0) {
            const [px, py] = this._popup.get_position();
            const origin = this._getPopupOriginTransform(px, py);
            const content = this._popup.get_last_child();
            if (content) {
                content.ease({
                    opacity: 0,
                    translation_y: -10,
                    duration: 110,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                });
            }
            this._popup.ease({
                scale_y: origin.scaleY,
                duration: 280,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            });
            this._popup.ease({
                scale_x: origin.scaleX,
                translation_x: origin.dx,
                translation_y: origin.dy,
                duration: 330,
                mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            });
            this._popup.ease({
                opacity: 0,
                duration: 120,
                delay: 210,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => this._removePopup(),
            });
        } else {
            this._removePopup();
        }

        this._popupVisible = false;
    }

    _scheduleClose(delay) {
        this._clearCloseTimer();

        this._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._closeTimer = 0;
            this.destroyPopup();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearCloseTimer() {
        if (!this._closeTimer) return;

        GLib.source_remove(this._closeTimer);
        this._closeTimer = 0;
    }

    _clearEqAnimation() {
        this._eqActive = false;
        this._eqPlaying = false;
        this._eqBars = null;
        this._eqTimers.forEach(id => GLib.source_remove(id));
        this._eqTimers = [];
        this._syncAudioVisualizer();
    }

    _syncAudioVisualizer() {
        const shouldRun = (this._eqPlaying && this._eqBars?.length > 0)
            || (this._standbyEqPlaying && this._standbyEqBars?.length > 0);
        if (shouldRun && this._audioAvailable) {
            if (!this._audioVisualizer.running)
                this._audioVisualizer.start();
        } else {
            this._audioVisualizer.stop();
        }
    }

    _applyAudioLevels(levels) {
        const apply = bars => {
            if (!bars) return;
            for (let i = 0; i < bars.length && i < levels.length; i++) {
                const bar = bars[i];
                if (bar.get_parent())
                    bar.set_scale(1, levels[i]);
            }
        };
        if (this._eqPlaying)
            apply(this._eqBars);
        if (this._standbyEqPlaying)
            apply(this._standbyEqBars);
    }

    _startFallbackEqAnimations() {
        if (this._eqPlaying && this._eqBars && !this._eqActive)
            this._animateFallbackBars(this._eqBars, true);
        if (this._standbyEqPlaying && this._standbyEqBars && !this._standbyEqActive)
            this._animateFallbackBars(this._standbyEqBars, false);
    }

    _animateFallbackBars(bars, isPopup) {
        const lowScales = [0.25, 0.35, 0.50, 0.30, 0.20];
        const highScales = [0.65, 0.95, 1.0, 0.85, 0.60];
        const barSpeeds = [480, 400, 520, 440, 500];
        if (isPopup)
            this._eqActive = true;
        else
            this._standbyEqActive = true;

        bars.forEach((bar, i) => {
            const isActive = () => (isPopup ? this._eqActive : this._standbyEqActive);
            const animateUp = () => {
                if (!isActive() || !bar.get_parent()) return;
                bar.ease({
                    scale_y: highScales[i],
                    duration: barSpeeds[i],
                    mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                    onComplete: () => animateDown(),
                });
            };
            const animateDown = () => {
                if (!isActive() || !bar.get_parent()) return;
                bar.ease({
                    scale_y: lowScales[i],
                    duration: barSpeeds[i],
                    mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                    onComplete: () => animateUp(),
                });
            };

            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, i * 70, () => {
                if (isPopup)
                    this._eqTimers = this._eqTimers.filter(timer => timer !== id);
                else
                    this._standbyEqTimers = this._standbyEqTimers.filter(timer => timer !== id);
                animateUp();
                return GLib.SOURCE_REMOVE;
            });
            if (isPopup)
                this._eqTimers.push(id);
            else
                this._standbyEqTimers.push(id);
        });
    }

    buildPopupContent(player, players) {
        if (!this._popup || !player) {
            this._playerSelected = false;
            return;
        }

        if (this._seekDrag) {
            const target = this._seekDrag.player;
            if (player.busName === target.busName && player.trackId === target.trackId && player.canSeek)
                return;
            this._finishSeek(false);
        }

        const track = {
            busName: player.busName,
            key: player.trackId || `${player.title}\n${player.artist}`,
        };
        if (this._artTrack && (this._artTrack.busName !== track.busName || this._artTrack.key !== track.key)) {
            this._artFlip = {
                content: this._artFlip && this._artFlip.phase !== 'in'
                    ? this._artFlip.content : this._artContent,
                direction: this._artFlipDirection,
                phase: 'out',
                startedAt: GLib.get_monotonic_time(),
                actor: null,
                overlay: null,
            };
            this._artFlipDirection = 1;
        }
        this._artTrack = track;

        this._destroyPlayerMenu();
        this._destroyPlayerPill();
        this._clearEqAnimation();

        for (const child of this._popup.get_children().slice())
            child.destroy();

        this._progressOuter = null;
        this._progressFill = null;
        this._progressColor = null;
        this._progressThumb = null;
        this._currentTimeLabel = null;
        this._totalTimeLabel = null;
        this._playPauseIcon = null;
        this._popup.style = this._getPopupStyle();
        const glass = this._addGlassBackground(this._popup, THEME.radius);
        this._clickWaveLayer = new St.DrawingArea({ x_expand: true, y_expand: true });
        this._clickWaveLayer.connect('repaint', area => this._drawClickWave(area));
        this._popup.add_child(this._clickWaveLayer);

        const mainBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'padding: 22px; spacing: 20px;',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._popup.add_child(mainBox);

        mainBox.add_child(this._createArtFrame(player, glass));
        mainBox.add_child(this._createDetails(player));
        this._animateArtworkFlip();
        this.updateProgress(player.position, player);

        if (players.length > 1)
            this._createPlayerPill(players, player);

        // Pop only when the dropdown selection caused this rebuild — control
        // buttons (play/pause can switch the active player in auto mode) must
        // not bounce the card.
        if (this._playerSelected) {
            this._playerSelected = false;
            this._popPlayerCard();
        }
    }

    // Smooth move + scale card transition when switching between media apps,
    // matching StandBy's weighted glide feel.
    _popPlayerCard() {
        if (!this._popup) return;

        this._popup.set_pivot_point(0.5, 0.5);
        this._popup.remove_transition('scale-x');
        this._popup.remove_transition('scale-y');
        this._popup.remove_transition('translation-y');
        this._popup.set_scale(0.94, 0.94);
        this._popup.translation_y = 14;
        this._popup.ease({
            scale_x: 1,
            scale_y: 1,
            translation_y: 0,
            duration: 340,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        const content = this._popup.get_last_child();
        if (content) {
            content.opacity = 0;
            content.translation_x = 18;
            content.ease({
                opacity: 255,
                translation_x: 0,
                duration: 280,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    updateProgress(position, player) {
        if (this._seekDrag)
            position = this._seekDrag.position;
        const safePosition = Math.max(0, Number.isFinite(position) ? position : 0);

        if (this._progressFill && player.trackLen > 0) {
            const frac = Math.min(1, safePosition / player.trackLen);
            const width = this._progressOuter.get_width() || 0;
            if (width > 0) {
                const radius = frac >= 0.995 ? '99px' : '99px 0 0 99px';
                this._progressFill.set_style(`width: ${Math.round(width * frac)}px; border-radius: ${radius};`);
                this._progressFill.visible = frac > 0;
                if (this._progressThumb) {
                    const thumbWidth = this._progressThumb.get_width() || 12;
                    this._progressThumb.translation_x = Math.max(0, Math.min(
                        width - thumbWidth, width * frac - thumbWidth / 2));
                }
            }
        }

        if (this._currentTimeLabel) {
            const formatted = this._formatTime(safePosition);
            if (this._currentTimeLabel.text !== formatted)
                this._currentTimeLabel.text = formatted;
        }

        if (this._totalTimeLabel) {
            const remaining = player.trackLen > 0
                ? `−${this._formatTime(Math.max(0, player.trackLen - safePosition))}`
                : '0:00';
            if (this._totalTimeLabel.text !== remaining)
                this._totalTimeLabel.text = remaining;
        }

        if (this._playPauseIcon && player) {
            this._playPauseIcon.icon_name = player.status === 'Playing'
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic';
        }

        if (this._standbyVisible)
            this._updateStandbyProgress(position, player);
    }

    _updateSeek(event) {
        const [x] = event.get_coords();
        const [left] = this._progressOuter.get_transformed_position();
        const [width] = this._progressOuter.get_transformed_size();
        const { player } = this._seekDrag;
        const fraction = Math.max(0, Math.min(1, (x - left) / Math.max(1, width)));
        this._seekDrag.position = Math.min(player.trackLen - 1, Math.round(fraction * player.trackLen));
        this.updateProgress(this._seekDrag.position, player);
    }

    _setThumbVisible(thumb, visible) {
        if (!thumb || thumb._thumbShown === visible) return;
        thumb._thumbShown = visible;
        thumb.remove_all_transitions();
        thumb.ease({
            opacity: visible ? 255 : 0,
            scale_x: visible ? 1 : 0.4,
            scale_y: visible ? 1 : 0.4,
            duration: visible ? 140 : 150,
            mode: visible ? Clutter.AnimationMode.EASE_OUT_BACK : Clutter.AnimationMode.EASE_IN_QUAD,
        });
    }

    async _finishSeek(commit) {
        const seek = this._seekDrag;
        this._seekDrag = null;
        if (!this._progressOuter?.hover)
            this._setThumbVisible(this._progressThumb, false);
        if (!this._pointerInsidePopup() && !this._playerMenuOpen)
            this._scheduleClose(CONFIG.popupLeaveCloseDelay);

        const success = commit && await this._onSeek?.(seek.position, seek.player);
        const player = this._progressPlayer;
        if (this._popupVisible && player?.busName === seek.player.busName
            && player.trackId === seek.player.trackId)
            this.updateProgress(success ? seek.position : player.position, player);
    }

    _removePopup() {
        if (!this._popup) return;

        this._clearEqAnimation();

        Main.layoutManager.removeChrome(this._popup);
        this._artFrame = null;
        this._artFlip = null;
        this._artTrack = null;
        this._artContent = null;
        this._artReady = false;
        this._artFlipDirection = 1;
        this._clickWaveLayer = null;
        this._popup.destroy();
        this._popup = null;
        this._progressOuter = null;
        this._progressPlayer = null;
        this._progressFill = null;
        this._progressThumb = null;
        this._currentTimeLabel = null;
        this._totalTimeLabel = null;
        this._playPauseIcon = null;
    }

    _getPopupPosition() {
        const area = this._getHoverArea();
        const { monitor } = area;
        const extraHeight = this._playerPill ? (this._playerPill.height || 40) + 10 : 0;
        const height = CONFIG.height + extraHeight;
        const x = Math.max(monitor.x, Math.min(monitor.x + Math.max(0, monitor.width - CONFIG.width),
            area.x + Math.round((area.width - CONFIG.width) / 2)));
        let y = area.y + area.height + CONFIG.topMargin;
        if (y + height > monitor.y + monitor.height)
            y = area.y - height - CONFIG.topMargin;
        y = Math.max(monitor.y, Math.min(monitor.y + Math.max(0, monitor.height - height), y));
        return [x, y];
    }

    _createDetails(player) {
        const rightBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: 'spacing: 3px; min-width: 80px;',
            x_expand: true,
            y_expand: true,
        });

        const headerRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 10px;',
            x_expand: true,
        });

        const titleLabel = new St.Label({
            text: player.title || 'Unknown',
            style: `font-weight: 600; font-size: 18px; color: ${THEME.text}; text-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleLabel.clutter_text.set_ellipsize(3);
        headerRow.add_child(titleLabel);
        headerRow.add_child(this._createStatusPill(player));
        rightBox.add_child(headerRow);

        const artistLabel = new St.Label({
            text: player.artist || 'Unknown Artist',
            style: 'font-size: 14px; color: #c6d7ed;',
        });
        artistLabel.clutter_text.set_ellipsize(3);
        rightBox.add_child(artistLabel);

        this._progressPlayer = player;
        const progOuter = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            style: 'height: 14px; margin-top: 5px;',
            x_expand: true,
            reactive: Boolean(player.canSeek && player.trackId && player.trackLen > 0),
            track_hover: true,
        });
        this._progressOuter = progOuter;
        const track = new St.Widget({
            style_class: 'dinamic-progress-track',
            y: 4,
        });
        track.add_constraint(new Clutter.BindConstraint({
            source: progOuter,
            coordinate: Clutter.BindCoordinate.WIDTH,
        }));
        progOuter.add_child(track);
        this._progressFill = new St.Widget({
            style_class: 'dinamic-progress-fill',
            style: 'width: 0px;',
            y: 4,
        });
        progOuter.add_child(this._progressFill);
        this._progressThumb = new St.Widget({
            style_class: 'dinamic-progress-thumb',
            y: 1,
            opacity: 0,
        });
        this._progressThumb.set_pivot_point(0.5, 0.5);
        this._progressThumb.set_scale(0.4, 0.4);
        progOuter.add_child(this._progressThumb);
        progOuter.connect('notify::hover', () => {
            const show = progOuter.reactive && (progOuter.hover || Boolean(this._seekDrag));
            this._setThumbVisible(this._progressThumb, show);
        });

        // Apply the initial position once the track has an allocated width.
        const sizeId = progOuter.connect('notify::width', () => {
            const width = progOuter.get_width();
            if (width <= 0) return;
            this.updateProgress(player.position, player);
            progOuter.disconnect(sizeId);
        });

        rightBox.add_child(progOuter);

        const remainingTime = player.trackLen > 0
            ? `−${this._formatTime(Math.max(0, player.trackLen - (player.position || 0)))}`
            : '0:00';
        const timeRow = new St.BoxLayout({
            style: 'margin-top: 2px;',
            x_expand: true,
        });
        this._currentTimeLabel = new St.Label({
            text: this._formatTime(player.position),
            style: 'font-size: 11px; font-weight: 600; color: rgba(255, 255, 255, 0.72);',
            x_align: Clutter.ActorAlign.START,
        });
        this._totalTimeLabel = new St.Label({
            text: remainingTime,
            style: 'font-size: 11px; font-weight: 600; color: rgba(255, 255, 255, 0.72);',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
        });
        timeRow.add_child(this._currentTimeLabel);
        timeRow.add_child(this._totalTimeLabel);
        rightBox.add_child(timeRow);

        rightBox.add_child(this._createControls(player));

        return rightBox;
    }

    _createArtFrame(player, { glass, glow }) {
        const artIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            style: 'width: 118px; height: 118px;',
            icon_size: 118,
        });

        // St never clips children to border-radius, so the art is
        // pre-rounded — corners cut to transparent in the pixel buffer
        // (_roundArtPixbuf) — before it's shown. Loaded via Gio async,
        // which works on every supported shell.

        const artFrame = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: 132,
            height: 132,
            reactive: true,
            track_hover: true,
            accessible_name: 'Open StandBy mode',
            style: `
                width: 132px;
                height: 132px;
                padding: 0;
                border-radius: 20px;
                background-color: rgba(0, 0, 0, 0);
            `,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        artFrame.add_child(artIcon);
        artFrame.set_pivot_point(0.5, 0.5);

        let artPressCoords = null;
        artFrame.connect('enter-event', () => {
            artFrame.ease({
                scale_x: 1.04,
                scale_y: 1.04,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            return Clutter.EVENT_PROPAGATE;
        });
        artFrame.connect('leave-event', () => {
            artPressCoords = null;
            artFrame.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            return Clutter.EVENT_PROPAGATE;
        });
        artFrame.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === 1)
                artPressCoords = event.get_coords();
            return Clutter.EVENT_PROPAGATE;
        });
        artFrame.connect('button-release-event', (_actor, event) => {
            if (event.get_button() !== 1 || !artPressCoords)
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = event.get_coords();
            const [startX, startY] = artPressCoords;
            artPressCoords = null;
            if (Math.hypot(x - startX, y - startY) < 12) {
                this.showStandby(this._progressPlayer || player);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._artFrame = artFrame;
        this._artContent = null;
        this._artReady = !player.artUrl;

        if (player.artUrl) {
            let file = null;
            try {
                file = Gio.File.new_for_uri(player.artUrl);
            } catch (_e) {
                // Keep the generic fallback icon if the player gives a bad art URL.
            }

            if (file) {
                const cancellable = new Gio.Cancellable();
                artFrame.connect('destroy', () => cancellable.cancel());
                // Keep the fallback hidden while loading so it doesn't
                // flash as "not found"; it only reappears on failure.
                artIcon.opacity = 0;
                file.load_contents_async(cancellable, (f, res) => {
                    if (cancellable.is_cancelled()) return;
                    if (!artIcon.get_parent()) return; // popup closed/rebuilt

                    let pixbuf = null;
                    try {
                        const [ok, bytes] = f.load_contents_finish(res);
                        if (ok && bytes) {
                            const loader = GdkPixbuf.PixbufLoader.new();
                            loader.write(bytes);
                            loader.close();
                            pixbuf = loader.get_pixbuf();
                        }
                    } catch (_e) {}

                    if (!pixbuf) {
                        artIcon.opacity = 255;
                        this._artReady = true;
                        this._animateArtworkFlip();
                        return;
                    }

                    const color = _getArtworkGlow(pixbuf);
                    if (color) {
                        this._progressColor = color;
                        this.updateProgress(player.position, player);
                        glow.set_style(`${glow.get_style()}
                            background-gradient-direction: vertical;
                            background-gradient-start: rgba(${color}, 0);
                            background-gradient-end: rgba(${color}, 0.14);
                        `);
                    }

                    // St.Icon lost its pixbuf setter on newer shells, so the
                    // rounded art is shown as raw RGBA in an StImageContent —
                    // the same content type St.TextureCache fills.
                    const content = this._createRoundedArtContent(pixbuf, 132, 20);
                    if (!content) {
                        artIcon.opacity = 255;
                        this._artReady = true;
                        this._animateArtworkFlip();
                        return;
                    }

                    const artImage = new Clutter.Actor({
                        content,
                        width: 132,
                        height: 132,
                    });
                    artImage.set_position(0, 0);
                    artFrame.insert_child_at_index(artImage, 1);
                    this._artContent = content;
                    this._artReady = true;
                    this._animateArtworkFlip();
                    // The fallback stays hidden behind the art — it would
                    // show through the transparent rounded corners.
                });
            } else {
                this._artReady = true;
            }
        }

        // Wrap art + badge using FixedLayout so set_position() is respected
        const wrapper = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: 132,
            height: 132,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        artFrame.set_position(0, 0);
        wrapper.add_child(artFrame);

        const appIcon = player.appIconName;
        if (appIcon) {
            const badgeIcon = new St.Icon({
                // default fallbacks render a generic app icon instead of
                // leaving the badge blank when the name isn't in the theme
                gicon: Gio.ThemedIcon.new_with_default_fallbacks(appIcon),
                icon_size: 30,
                style: 'width: 30px; height: 30px;',
            });
            const badge = new St.Bin({
                child: badgeIcon,
                style: `
                    width: 32px;
                    height: 32px;
                    border-radius: 10px 10px 20px 10px;
                    background-color: rgba(10, 10, 12, 0.88);
                    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.55);
                `,
            });
            badge.set_position(100, 100);
            wrapper.add_child(badge);
        }

        return wrapper;
    }

    _createStatusPill(player) {
        const isPlaying = player.status === 'Playing';

        const barBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 2px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const bars = [];
        const lowScales = [0.25, 0.35, 0.50, 0.30, 0.20];
        const restingScales = [0.25, 0.45, 0.65, 0.45, 0.25];

        for (let i = 0; i < lowScales.length; i++) {
            const bar = new St.Widget({
                style_class: 'dinamic-status-bar',
                y_align: Clutter.ActorAlign.CENTER,
                opacity: i === 0 || i === lowScales.length - 1 ? 200 : 255,
            });
            bar.set_pivot_point(0.5, 0.5);
            bar.set_scale(1, isPlaying ? lowScales[i] : restingScales[i]);
            bars.push(bar);
            barBox.add_child(bar);
        }

        this._eqBars = bars;
        this._eqPlaying = isPlaying;

        // Drive bars from live audio when available; fall back to sine animation otherwise.
        if (isPlaying) {
            if (this._audioAvailable)
                this._syncAudioVisualizer();
            else
                this._animateFallbackBars(bars, true);
        } else {
            this._syncAudioVisualizer();
        }

        return new St.Bin({
            style: 'margin-right: 8px;',
            child: barBox,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: isPlaying ? 'Playing' : 'Paused',
        });
    }

    _createControls(player) {
        const controls = new St.BoxLayout({
            style: 'spacing: 14px; padding-top: 2px;',
            x_align: Clutter.ActorAlign.CENTER,
        });

        controls.add_child(this._makeButton('media-skip-backward-symbolic', () => this._skipTrack('Previous')));

        this._playPauseIcon = new St.Icon({
            icon_name: player.status === 'Playing'
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic',
            style: 'width: 32px; height: 32px;',
            icon_size: 32,
        });
        const playPauseButton = new St.Button({
            style_class: 'dinamic-control-button dinamic-primary-button',
            style: this._getButtonStyle(true),
            child: this._playPauseIcon,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: player.status === 'Playing' ? 'Pause' : 'Play',
        });
        playPauseButton.set_pivot_point(0.5, 0.5);
        playPauseButton.connect('button-press-event', () => {
            playPauseButton.ease({ scale_x: 0.78, scale_y: 0.78, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            return Clutter.EVENT_PROPAGATE;
        });
        playPauseButton.connect('button-release-event', () => {
            playPauseButton.ease({ scale_x: 1.10, scale_y: 1.10, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            playPauseButton.ease({ scale_x: 1, scale_y: 1, duration: 220, delay: 100, mode: Clutter.AnimationMode.EASE_OUT_BACK });
            return Clutter.EVENT_PROPAGATE;
        });
        playPauseButton.connect('clicked', () => this._onControl('PlayPause'));
        controls.add_child(playPauseButton);

        controls.add_child(this._makeButton('media-skip-forward-symbolic', () => this._skipTrack('Next')));
        return controls;
    }

    _skipTrack(method) {
        this._artFlipDirection = method === 'Previous' ? -1 : 1;
        this._onControl(method);
    }

    _animateArtworkFlip() {
        const art = this._artFrame;
        const flip = this._artFlip;
        if (!art || !flip) return;

        if (flip.actor !== art) {
            flip.actor = art;
            if (flip.phase !== 'in') {
                flip.overlay = flip.content
                    ? new Clutter.Actor({ content: flip.content, width: 132, height: 132 })
                    : new St.Icon({ icon_name: 'audio-x-generic-symbolic', icon_size: 118 });
                art.add_child(flip.overlay);
            }
        }

        const isCurrent = () => this._artFrame === art && this._artFlip === flip;
        art.remove_transition('rotation-angle-y');
        if (flip.phase === 'out') {
            const elapsed = (GLib.get_monotonic_time() - flip.startedAt) / 1000;
            const progress = Math.min(1, elapsed / CONFIG.artFlipDuration);
            art.rotation_angle_y = flip.direction * 90 * progress ** 2;
            if (progress < 1) {
                art.ease({
                    rotation_angle_y: flip.direction * 90,
                    duration: CONFIG.artFlipDuration - elapsed,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if (!isCurrent()) return;
                        flip.phase = 'waiting';
                        this._animateArtworkFlip();
                    },
                });
                return;
            }
            flip.phase = 'waiting';
        }

        // Swap faces at the edge, after the new cover has loaded. Never
        // expose a mirrored back face or reveal an empty loading frame.
        if (flip.phase === 'waiting') {
            art.rotation_angle_y = flip.direction * 90;
            if (!this._artReady) return;
            flip.overlay?.destroy();
            flip.overlay = null;
            flip.phase = 'in';
            flip.startedAt = GLib.get_monotonic_time();
        }
        if (!this._artReady) {
            art.rotation_angle_y = -flip.direction * 90;
            flip.startedAt = null;
            return;
        }

        flip.startedAt ??= GLib.get_monotonic_time();
        const elapsed = (GLib.get_monotonic_time() - flip.startedAt) / 1000;
        const progress = Math.min(1, elapsed / CONFIG.artFlipDuration);
        art.rotation_angle_y = -flip.direction * 90 * (1 - progress) ** 3;
        art.ease({
            rotation_angle_y: 0,
            duration: Math.max(0, CONFIG.artFlipDuration - elapsed),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (!isCurrent()) return;
                art.rotation_angle_y = 0;
                this._artFlip = null;
            },
        });
    }

    _makeButton(iconName, callback) {
        const icon = new St.Icon({
            icon_name: iconName,
            style: 'width: 28px; height: 28px;',
            icon_size: 28,
        });
        const button = new St.Button({
            style_class: 'dinamic-control-button dinamic-secondary-button',
            style: this._getButtonStyle(false),
            child: icon,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: iconName === 'media-skip-backward-symbolic' ? 'Previous track' : 'Next track',
        });
        button.set_pivot_point(0.5, 0.5);
        button.connect('button-press-event', () => {
            button.ease({ scale_x: 0.80, scale_y: 0.80, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('button-release-event', () => {
            button.ease({ scale_x: 1.10, scale_y: 1.10, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            button.ease({ scale_x: 1, scale_y: 1, duration: 220, delay: 100, mode: Clutter.AnimationMode.EASE_OUT_BACK });
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('clicked', callback);
        return button;
    }

    // Compact standalone trigger for the player dropdown: its own chrome
    // actor below the popup, so the selector isn't part of the popup frame.
    _createPlayerPill(players, activePlayer) {
        const statusRank = { Playing: 0, Paused: 1 };
        const sorted = [...players].sort((a, b) =>
            (statusRank[a.status] ?? 2) - (statusRank[b.status] ?? 2));

        // The pill previews the other player — never the one the popup
        // shows — so the selector always offers something new. Sorting
        // Playing players first picks a playing app when there is one.
        const display = sorted.find(p => p.busName !== activePlayer.busName) || activePlayer;

        const icon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 18,
            style: 'width: 18px; height: 18px; icon-size: 18px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (display.appIconName) {
            icon.gicon = Gio.ThemedIcon.new_with_default_fallbacks(display.appIconName);
        }

        const label = new St.Label({
            text: _prettyPlayerName(display),
            style: `font-size: 13px; font-weight: 700; color: ${THEME.text};`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.set_ellipsize(3);

        const sepLabel = new St.Label({
            text: '·',
            style: `font-size: 13px; font-weight: 600; color: ${THEME.dimText};`,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const songLabel = new St.Label({
            text: display.title || '',
            style: `font-size: 12px; color: ${THEME.dimText};`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        songLabel.clutter_text.set_ellipsize(3);

        const arrow = new St.Icon({
            icon_name: 'pan-down-symbolic',
            icon_size: 14,
            style: 'width: 14px; height: 14px; color: rgba(255, 255, 255, 0.72);',
            y_align: Clutter.ActorAlign.CENTER,
        });
        arrow.set_pivot_point(0.5, 0.5);
        this._playerPillArrow = arrow;

        // Stack the glass surface behind a vertical content box. Keeping
        // the width constrained lets long titles ellipsize inside the pill.
        const pill = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'dinamic-player-pill',
            style: `
                border-radius: 28px;
                width: ${CONFIG.width}px;
                box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
            `,
            reactive: true,
            can_focus: true,
            track_hover: true,
            opacity: 0,
        });
        this._addGlassBackground(pill, 28);
        this._playerPillContent = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: 'padding: 13px 18px;',
            x_expand: true,
            y_expand: true,
        });
        pill.add_child(this._playerPillContent);

        const trigger = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 10px;',
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        trigger.add_child(icon);
        trigger.add_child(label);
        trigger.add_child(sepLabel);
        trigger.add_child(songLabel);
        trigger.add_child(arrow);
        this._playerPillContent.add_child(trigger);

        // Only the trigger row opens/toggles the dropdown — the pill
        // itself stays click-free so the player rows own their clicks.
        trigger.connect('button-press-event', () => {
            if (this._playerMenuOpen) {
                debugLog('trigger press: close');
                this._closePlayerMenu();
            } else {
                debugLog('trigger press: open');
                this._openPlayerMenu(sorted, activePlayer);
            }
            return Clutter.EVENT_STOP;
        });

        // The pill behaves like part of the popup for close timing: entering
        // it cancels the close, leaving it (with no menu open) starts it.
        pill.connect('enter-event', () => {
            this._clearCloseTimer();
            return Clutter.EVENT_PROPAGATE;
        });
        pill.connect('leave-event', () => {
            if (!this._playerMenuOpen)
                this._scheduleClose(CONFIG.popupLeaveCloseDelay);
            return Clutter.EVENT_PROPAGATE;
        });
        pill.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape && this._playerMenuOpen) {
                this._closePlayerMenu();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Size is only known after the first allocation; place it centered
        // under the popup then (the popup's position is stable from showPopup).
        pill.connect('notify::height', () => this._placePlayerPill());

        this._playerPill = pill;
        Main.layoutManager.addChrome(pill, { trackFullscreen: true });
    }

    _placePlayerPill() {
        if (!this._playerPill || !this._popup) return;

        const [px, py] = this._popup.get_position();
        const pw = this._popup.get_width() || CONFIG.width;
        const ph = this._popup.get_height() || CONFIG.height;

        // Force the exact popup width — belt and braces on the CSS width,
        // so the pill can never render wider than the popup.
        this._playerPill.set_width(pw);
        this._playerPill.set_position(
            px + Math.floor((pw - this._playerPill.get_width()) / 2),
            py + ph + 10);

        if (this._playerPill.opacity === 0) {
            // Liquid glide out from beneath the popup card.
            this._playerPill.set_pivot_point(0.5, 0);
            this._playerPill.set_scale(0.86, 0.72);
            this._playerPill.translation_y = -24;
            this._playerPill.ease({
                opacity: 255,
                duration: 180,
                delay: 60,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            this._playerPill.ease({
                scale_x: 1,
                scale_y: 1,
                translation_y: 0,
                duration: 420,
                delay: 40,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        }
    }

    // Animated exit on popup close, silent on content rebuild (the popup
    // stays visible, so a shrinking pill would look broken). Same contract
    // as _destroyPlayerMenu: no close-timer re-arm.
    _destroyPlayerPill(animate = false) {
        if (!this._playerPill) return;

        const pill = this._playerPill;
        this._playerPill = null;
        this._playerPillContent = null;
        this._playerPillArrow = null;

        if (animate && CONFIG.animCloseDuration > 0) {
            pill.ease({
                scale_x: 0.86,
                scale_y: 0.72,
                translation_y: -24,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            });
            pill.ease({
                opacity: 0,
                duration: 150,
                delay: 80,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => this._removePlayerPill(pill),
            });
        } else {
            this._removePlayerPill(pill);
        }
    }

    _removePlayerPill(pill) {
        if (!pill.get_parent()) return;

        Main.layoutManager.removeChrome(pill);
        pill.destroy();
    }

    // The dropdown expands inside the pill card itself (a modern select
    // look): opening appends the player rows under the trigger row, so the
    // same frame grows downward. An invisible full-monitor grab underneath
    // closes it on outside click.
    _openPlayerMenu(players, activePlayer) {
        this._destroyPlayerMenu();

        const monitor = Main.layoutManager.primaryMonitor;

        // The grab must sit UNDER the card so the card keeps its clicks:
        // add the grab first, then re-raise the card above it.
        this._playerGrab = new St.Widget({
            reactive: true,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            style: 'background-color: rgba(0, 0, 0, 0);',
        });
        this._playerGrab.connect('button-press-event', () => {
            this._closePlayerMenu();
            return Clutter.EVENT_STOP;
        });
        Main.layoutManager.addChrome(this._playerGrab);

        Main.layoutManager.removeChrome(this._playerPill);
        Main.layoutManager.addChrome(this._playerPill, { trackFullscreen: true });

        const items = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: `
                spacing: 4px;
                margin-top: 10px;
                padding-top: 10px;
                border-top: 1px solid rgba(255, 255, 255, 0.08);
            `,
            opacity: 0,
        });
        for (const player of players) {
            items.add_child(this._createPlayerMenuItem(player,
                player.busName === activePlayer.busName, activePlayer));
        }

        this._playerPillContent.add_child(items);
        this._playerMenu = items;
        this._playerMenuOpen = true;
        this._clearCloseTimer();
        this._playerPill.grab_key_focus();

        this._playerPillArrow?.ease({
            rotation_angle_z: 180,
            duration: 220,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        // Smooth downward glide for the player rows.
        items.translation_y = -8;
        items.ease({
            opacity: 255,
            translation_y: 0,
            duration: 220,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _createPlayerMenuItem(player, isActive, activePlayer) {
        const icon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 18,
            style: 'width: 18px; height: 18px; icon-size: 18px;',
        });
        if (player.appIconName) {
            icon.gicon = Gio.ThemedIcon.new_with_default_fallbacks(player.appIconName);
        }

        const name = new St.Label({
            text: _prettyPlayerName(player),
            style: `font-size: 13px; font-weight: 700; color: ${THEME.text};`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        name.clutter_text.set_ellipsize(3);

        const song = new St.Label({
            text: player.title || '',
            style: `font-size: 12px; color: ${THEME.dimText};`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        song.clutter_text.set_ellipsize(3);

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 10px;',
            x_expand: true,
        });
        box.add_child(icon);
        box.add_child(name);
        box.add_child(song);

        // Only the controlled player's row dances when it's actually
        // playing — other rows that report Playing stay still, so exactly
        // one animation shows. Otherwise the controlled row gets the check.
        if (player.status === 'Playing' && player.busName === activePlayer.busName)
            box.add_child(this._createMenuEq());
        else if (isActive) {
            box.add_child(new St.Icon({
                icon_name: 'object-select-symbolic',
                icon_size: 14,
                style: `width: 14px; height: 14px; color: ${THEME.accent};`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        const item = new St.Button({
            style_class: 'dinamic-player-menu-item',
            style: `
                border-radius: 16px;
                padding: 10px 14px;
                ${isActive ? 'background-color: rgba(255, 255, 255, 0.08);' : ''}
            `,
            child: box,
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: true,
        });
        item.connect('clicked', () => {
            debugLog(`item clicked: ${player.busName}`);
            this._closePlayerMenu();
            this._playerSelected = true;
            this._onSelectPlayer(player.busName);
            this._scheduleClose(CONFIG.autoCloseDelay);
        });
        return item;
    }

    // Mini animated equalizer for the playing row, accent-colored. Only the
    // startup timeouts are tracked; the ease chain dies with the bars.
    _createMenuEq() {
        const barBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 2px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const heights = [5, 2, 6];
        const scales = [1.8, 1.3, 2.2];
        const speeds = [420, 360, 500];

        heights.forEach((base, i) => {
            const bar = new St.Widget({
                style: `
                    width: 3px;
                    min-height: 4px;
                    height: ${base}px;
                    background-color: ${THEME.accent};
                    border-radius: 2px;
                `,
            });
            bar.set_pivot_point(0.5, 1.0);
            barBox.add_child(bar);

            const animateUp = () => {
                if (!bar.get_parent()) return;
                bar.ease({
                    scale_y: scales[i],
                    duration: speeds[i],
                    mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                    onComplete: () => animateDown(),
                });
            };
            const animateDown = () => {
                if (!bar.get_parent()) return;
                bar.ease({
                    scale_y: 1.0,
                    duration: speeds[i],
                    mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                    onComplete: () => animateUp(),
                });
            };

            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, i * 90, () => {
                this._menuEqTimers = this._menuEqTimers.filter(timer => timer !== id);
                animateUp();
                return GLib.SOURCE_REMOVE;
            });
            this._menuEqTimers.push(id);
        });

        return barBox;
    }

    // User-facing close: tears the dropdown down, then re-arms the popup
    // close timer based on where the pointer is.
    _closePlayerMenu() {
        const hadMenu = this._playerMenu !== null;
        this._destroyPlayerMenu();
        if (!hadMenu) return;

        if (this._popup) {
            this._popup.grab_key_focus();
            const delay = this._pointerInsidePopup() || this._pointerInsidePlayerPill()
                ? CONFIG.autoCloseDelay
                : CONFIG.popupLeaveCloseDelay;
            this._scheduleClose(delay);
        }
    }

    _pointerInsidePopup(event = null) {
        if (!this._popup) return true;

        const [x, y] = event ? event.get_coords() : global.get_pointer();
        const [px, py] = this._popup.get_transformed_position();
        const [pw, ph] = this._popup.get_transformed_size();

        return x >= px && x <= px + pw && y >= py && y <= py + ph;
    }

    _pointerInsidePlayerPill() {
        if (!this._playerPill) return false;

        const [x, y] = global.get_pointer();
        const [px, py] = this._playerPill.get_transformed_position();
        const pw = this._playerPill.get_width();
        const ph = this._playerPill.get_height();

        return x >= px && x <= px + pw && y >= py && y <= py + ph;
    }

    // Silent teardown (no close-timer re-arm): the menu rows live inside
    // the pill card, so removing them just shrinks the card back. The grab
    // is chrome and must be removed explicitly.
    _destroyPlayerMenu() {
        this._menuEqTimers.forEach(id => GLib.source_remove(id));
        this._menuEqTimers = [];

        if (this._playerMenu) {
            this._playerMenu.destroy();
            this._playerMenu = null;
        }
        if (this._playerGrab) {
            Main.layoutManager.removeChrome(this._playerGrab);
            this._playerGrab.destroy();
            this._playerGrab = null;
        }

        this._playerMenuOpen = false;
        this._playerPillArrow?.ease({
            rotation_angle_z: 0,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _getPopupStyle() {
        return `
            border-radius: ${THEME.radius}px;
            box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28);
            width: ${CONFIG.width}px;
            height: ${CONFIG.height}px;
        `;
    }

    _getButtonStyle(primary) {
        const size = primary ? 44 : 36;

        return `
            padding: 0;
            color: ${THEME.text};
            width: ${size}px;
            height: ${size}px;
        `;
    }

    _addGlassBackground(actor, radius) {
        const background = new St.Widget({
            x_expand: true,
            y_expand: true,
        });
        actor.add_child(background);

        // A separate lower band keeps the artwork tint out of the center.
        // Both gradient stops use the same hue so only opacity increases.
        const glow = actor === this._popup ? new St.Widget({
            style_class: 'dinamic-art-glow',
            style: `height: 64px; border-radius: 0 0 ${radius}px ${radius}px;`,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.END,
        }) : null;
        if (glow)
            actor.add_child(glow);

        // Keep the tint above the blur so the dark-to-clear gradient is
        // composited over the sampled desktop rather than into the effect.
        const glass = new St.Widget({
            style_class: 'dinamic-glass-background',
            style: `
                border: none;
                border-radius: ${radius}px;
            `,
            x_expand: true,
            y_expand: true,
        });
        actor.add_child(glass);

        // Only the backing actor gets the effect, keeping text and controls sharp.
        background.add_effect(new BackdropBlur(radius));

        return { glass, glow };
    }

    _createPixbufContent(pixbuf) {
        const rgba = pixbuf.get_has_alpha()
            ? pixbuf
            : pixbuf.add_alpha(false, 0, 0, 0);
        const content = new St.ImageContent({
            preferredWidth: rgba.get_width(),
            preferredHeight: rgba.get_height(),
        });
        try {
            const coglContext = [];
            const mutterBackend = global.stage?.context?.get_backend?.();
            if (content.set_bytes.length === 6 && mutterBackend?.get_cogl_context)
                coglContext.push(mutterBackend.get_cogl_context());

            const bytes = rgba.get_data_as_bytes
                ? rgba.get_data_as_bytes()
                : new GLib.Bytes(rgba.get_pixels());
            content.set_bytes(
                ...coglContext,
                bytes,
                Cogl.PixelFormat.RGBA_8888,
                rgba.get_width(),
                rgba.get_height(),
                rgba.get_rowstride());
            return content;
        } catch (_e) {
            return null;
        }
    }

    _createRoundedArtContent(pixbuf, size, radius) {
        return this._createPixbufContent(_roundArtPixbuf(pixbuf, size, radius));
    }

    showStandby(player) {
        if (!player || this._standbyVisible) return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor) return;

        // Capture the popup's album art bounds and content, and hide only the
        // popup's art frame while the StandBy cover lifts smoothly out of it.
        // The popup itself dissolves naturally behind the fading backdrop.
        let originArt = null;
        const originGlowColor = this._progressColor;
        if (this._artFrame) {
            const [ax, ay] = this._artFrame.get_transformed_position();
            const [aw, ah] = this._artFrame.get_transformed_size();
            if (aw > 0 && ah > 0) {
                originArt = {
                    x: ax,
                    y: ay,
                    width: aw,
                    height: ah,
                    content: this._artContent,
                };
            }
            this._artFrame.opacity = 0;
        }
        this._clearCloseTimer();
        this._destroyPlayerMenu();

        if (this._standby)
            this._removeStandby();

        const artSize = Math.round(Math.max(250, Math.min(390, monitor.height * 0.40, monitor.width * 0.29)));
        const lyricArtSize = Math.round(Math.max(150, artSize - 150));
        const artRadius = Math.round(artSize * (20 / 132));
        const clockFontSize = Math.round(Math.max(84, Math.min(144, monitor.height * 0.135)));
        const rowHeight = Math.max(artSize, Math.round(clockFontSize + 265), lyricArtSize + 190);
        const rightWidth = Math.round(Math.max(380, Math.min(560, monitor.width - artSize - 180)));
        const columnGap = 76;

        const standby = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'dinamic-standby-overlay',
            reactive: true,
            can_focus: true,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
        });

        const backdrop = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style: 'background-color: #05060a;',
            x_expand: true,
            y_expand: true,
            opacity: 0,
        });
        standby.add_child(backdrop);

        const ambientLayer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        backdrop.add_child(ambientLayer);

        const vignetteLayer = new St.DrawingArea({
            x_expand: true,
            y_expand: true,
        });
        vignetteLayer.connect('repaint', area => this._drawStandbyVignette(area));
        backdrop.add_child(vignetteLayer);

        // Left: large clickable album art with subtle hover/press feedback
        const artWrapper = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: artSize,
            height: artSize,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        artWrapper.set_pivot_point(0.5, 0.5);

        const baseArtFrameStyle = `
            border-radius: ${artRadius}px;
            background-color: rgba(255, 255, 255, 0.04);
            box-shadow: 0 22px 54px rgba(0, 0, 0, 0.55);
        `;
        const artFrame = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: artSize,
            height: artSize,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Exit StandBy mode',
            style: baseArtFrameStyle,
        });
        artFrame.set_pivot_point(0.5, 0.5);
        artFrame.set_position(0, 0);

        const fallbackSize = Math.round(artSize * 0.42);
        const artFallbackIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: fallbackSize,
            style: `width: ${fallbackSize}px; height: ${fallbackSize}px; color: rgba(255, 255, 255, 0.48);`,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        artFrame.add_child(artFallbackIcon);

        artFrame.connect('enter-event', () => {
            artFrame.ease({
                scale_x: 1.03,
                scale_y: 1.03,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            return Clutter.EVENT_PROPAGATE;
        });
        artFrame.connect('leave-event', () => {
            artFrame.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            return Clutter.EVENT_PROPAGATE;
        });
        artFrame.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === 1) {
                artFrame.ease({
                    scale_x: 0.97,
                    scale_y: 0.97,
                    duration: 90,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        artFrame.connect('button-release-event', (_actor, event) => {
            if (event.get_button() === 1) {
                this.closeStandby(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        artFrame.connect('touch-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.TOUCH_END) {
                this.closeStandby(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        artWrapper.add_child(artFrame);

        const leftCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: `width: ${artSize}px; spacing: 18px;`,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        leftCol.add_child(artWrapper);

        // Right side: switches between Clock + Info (normal) and Full-height Lyrics
        const rightNormalBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: `width: ${rightWidth}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const clockSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        const clockLabel = new St.Label({
            text: '',
            x_align: Clutter.ActorAlign.CENTER,
            style: `font-size: ${clockFontSize}px; font-weight: 700; letter-spacing: -3px; color: #ffffff; text-shadow: 0 10px 36px rgba(0, 0, 0, 0.50);`,
        });
        clockLabel.clutter_text.ellipsize = 0;
        const dateLabel = new St.Label({
            text: '',
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 13px; font-weight: 600; letter-spacing: 2.4px; color: rgba(255, 255, 255, 0.66); text-shadow: 0 2px 10px rgba(0, 0, 0, 0.45); margin-bottom: 36px;',
        });
        dateLabel.clutter_text.ellipsize = 0;
        clockSection.add_child(clockLabel);
        clockSection.add_child(dateLabel);
        rightNormalBox.add_child(clockSection);

        const playerInfoBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        playerInfoBox.set_pivot_point(0.5, 0.5);

        const titleLabel = new St.Label({
            text: player.title || 'Unknown',
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 30px; font-weight: 700; color: #ffffff; text-shadow: 0 2px 14px rgba(0, 0, 0, 0.48);',
        });
        titleLabel.clutter_text.set_ellipsize(3);
        playerInfoBox.add_child(titleLabel);

        const artistLabel = new St.Label({
            text: player.artist || 'Unknown Artist',
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 18px; color: rgba(255, 255, 255, 0.72); text-shadow: 0 2px 10px rgba(0, 0, 0, 0.45); margin-top: 2px; margin-bottom: 14px;',
        });
        artistLabel.clutter_text.set_ellipsize(3);
        playerInfoBox.add_child(artistLabel);

        const controls = new St.BoxLayout({
            style: 'spacing: 42px; padding-top: 18px;',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const prevBtn = this._makeStandbyButton('media-skip-backward-symbolic', 40, 56, false, 'Previous track',
            () => this._skipStandbyTrack('Previous'));
        const playPauseIcon = new St.Icon({
            icon_name: player.status === 'Playing'
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic',
            style: 'width: 58px; height: 58px; icon-size: 58px;',
            icon_size: 58,
        });
        const playPauseBtn = this._makeStandbyButton(null, 58, 72, true,
            player.status === 'Playing' ? 'Pause' : 'Play',
            () => this._onControl('PlayPause'), playPauseIcon);
        const nextBtn = this._makeStandbyButton('media-skip-forward-symbolic', 40, 56, false, 'Next track',
            () => this._skipStandbyTrack('Next'));
        controls.add_child(prevBtn);
        controls.add_child(playPauseBtn);
        controls.add_child(nextBtn);
        playerInfoBox.add_child(controls);
        rightNormalBox.add_child(playerInfoBox);

        const lyricsHeight = rowHeight;
        const lyricsBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            width: rightWidth,
            style: `width: ${rightWidth}px; spacing: 14px; padding: 8px 0;`,
        });
        const lyricsScroll = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            clip_to_allocation: true,
            width: rightWidth,
            height: lyricsHeight,
            style: `width: ${rightWidth}px; height: ${lyricsHeight}px;`,
            reactive: true,
            visible: false,
            opacity: 0,
        });
        lyricsBox.set_position(0, 0);
        lyricsScroll.add_child(lyricsBox);
        lyricsScroll.connect('scroll-event', (_actor, event) => {
            const refs = this._standbyRefs;
            if (!refs || !refs.lyricsOpen || refs.lyricsData?.synced)
                return Clutter.EVENT_PROPAGATE;
            const dir = event.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.UP)
                delta = 56;
            else if (dir === Clutter.ScrollDirection.DOWN)
                delta = -56;
            else if (dir === Clutter.ScrollDirection.SMOOTH)
                delta = -event.get_scroll_delta()[1] * 36;
            if (!delta) return Clutter.EVENT_PROPAGATE;

            const maxOffset = Math.max(0, refs.lyricsBox.height - refs.lyricsScroll.height);
            const nextY = Math.max(-maxOffset, Math.min(0, refs.lyricsBox.translation_y + delta));
            refs.lyricsBox.remove_transition('translation-y');
            refs.lyricsBox.ease({
                translation_y: nextY,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            return Clutter.EVENT_STOP;
        });

        const rightBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: rightWidth,
            height: rowHeight,
            style: `width: ${rightWidth}px; height: ${rowHeight}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        rightBox.add_child(rightNormalBox);
        rightBox.add_child(lyricsScroll);

        const totalWidth = artSize + columnGap + rightWidth;
        const topRow = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            height: rowHeight,
            style: `spacing: ${columnGap}px; height: ${rowHeight}px;`,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        topRow.add_child(leftCol);
        topRow.add_child(rightBox);

        // Full-width seekbar spanning from beneath the artwork across to the right edge
        const seekSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: `width: ${totalWidth}px;`,
            x_align: Clutter.ActorAlign.CENTER,
        });

        const eqBin = new St.Bin({
            style: 'margin-bottom: 8px;',
            x_align: Clutter.ActorAlign.END,
        });
        seekSection.add_child(eqBin);

        const progOuter = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            style: 'height: 18px;',
            x_expand: true,
            reactive: Boolean(player.canSeek && player.trackId && player.trackLen > 0),
            track_hover: true,
        });
        const progTrack = new St.Widget({
            style_class: 'dinamic-standby-progress-track',
            y: 5,
        });
        progTrack.add_constraint(new Clutter.BindConstraint({
            source: progOuter,
            coordinate: Clutter.BindCoordinate.WIDTH,
        }));
        progOuter.add_child(progTrack);

        const progFill = new St.Widget({
            style_class: 'dinamic-standby-progress-fill',
            style: 'width: 0px;',
            y: 5,
        });
        progOuter.add_child(progFill);

        const progThumb = new St.Widget({
            style_class: 'dinamic-standby-progress-thumb',
            y: 2,
            opacity: 0,
        });
        progThumb.set_pivot_point(0.5, 0.5);
        progThumb.set_scale(0.4, 0.4);
        progOuter.add_child(progThumb);
        progOuter.connect('notify::hover', () => {
            const show = progOuter.reactive && (progOuter.hover || Boolean(this._standbySeekDrag));
            this._setThumbVisible(progThumb, show);
        });
        seekSection.add_child(progOuter);

        const timeRow = new St.BoxLayout({
            style: 'margin-top: 8px;',
            x_expand: true,
        });
        const currentTimeLabel = new St.Label({
            text: this._formatTime(player.position),
            style: 'font-size: 13px; font-weight: 600; color: rgba(255, 255, 255, 0.78); text-shadow: 0 1px 6px rgba(0, 0, 0, 0.45);',
            x_align: Clutter.ActorAlign.START,
        });
        const totalTimeLabel = new St.Label({
            text: player.trackLen > 0
                ? `−${this._formatTime(Math.max(0, player.trackLen - (player.position || 0)))}`
                : '0:00',
            style: 'font-size: 13px; font-weight: 600; color: rgba(255, 255, 255, 0.78); text-shadow: 0 1px 6px rgba(0, 0, 0, 0.45);',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
        });
        timeRow.add_child(currentTimeLabel);
        timeRow.add_child(totalTimeLabel);
        seekSection.add_child(timeRow);

        const centerBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: 'spacing: 48px; padding: 48px;',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        centerBox.add_child(topRow);
        centerBox.add_child(seekSection);
        centerBox.set_pivot_point(0.5, 0.5);
        standby.add_child(centerBox);

        // Top segmented slide bar: Clock | Lyrics
        const modeBar = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            style_class: 'dinamic-standby-mode-bar',
            style: 'width: 196px; height: 36px; margin-top: 32px;',
            width: 196,
            height: 36,
            reactive: true,
        });
        const modeThumb = new St.Widget({
            style_class: 'dinamic-standby-mode-thumb',
            width: 94,
            height: 28,
            x: 4,
            y: 3,
        });
        modeBar.add_child(modeThumb);

        const modeTabs = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            width: 188,
            height: 28,
            x: 4,
            y: 3,
        });
        const clockTabBtn = new St.Button({
            style_class: 'dinamic-standby-mode-tab dinamic-standby-mode-tab-active',
            label: 'Clock',
            width: 94,
            height: 28,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Clock view',
        });
        clockTabBtn.connect('clicked', () => this._setStandbyLyricsOpen(false));
        const lyricsTabBtn = new St.Button({
            style_class: 'dinamic-standby-mode-tab',
            label: 'Lyrics',
            width: 94,
            height: 28,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: 'Lyrics view',
        });
        lyricsTabBtn.connect('clicked', () => this._setStandbyLyricsOpen(true));
        modeTabs.add_child(clockTabBtn);
        modeTabs.add_child(lyricsTabBtn);
        modeBar.add_child(modeTabs);

        const modeBarContainer = new St.Bin({
            child: modeBar,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            visible: false,
            opacity: 0,
        });
        standby.add_child(modeBarContainer);

        // Seed the hero art with the already-loaded popup cover so the morph
        // starts immediately on frame 0 without flashing the fallback icon.
        let initialArtImage = null;
        if (originArt?.content) {
            initialArtImage = new Clutter.Actor({
                content: originArt.content,
                width: artSize,
                height: artSize,
            });
            artFrame.add_child(initialArtImage);
            artFallbackIcon.opacity = 0;
        }

        // Compute the exact hero transform from the small popup art to its
        // final centered position in StandBy.
        // Offset by half of (centerBox spacing 48 + seekSection ~78) = 63px.
        const destCx = monitor.x + (monitor.width - totalWidth) / 2 + artSize / 2;
        const destCy = monitor.y + monitor.height / 2 - 63;
        let heroOrigin = null;
        if (originArt) {
            const srcCx = originArt.x + originArt.width / 2;
            const srcCy = originArt.y + originArt.height / 2;
            heroOrigin = {
                scaleX: originArt.width / artSize,
                scaleY: originArt.height / artSize,
                dx: srcCx - destCx,
                dy: srcCy - destCy,
            };
        }

        this._standby = standby;
        this._standbyVisible = true;
        this._standbyRefs = {
            player,
            artSize,
            lyricArtSize,
            rightWidth,
            columnGap,
            artRadius,
            destCx,
            destCy,
            baseArtFrameStyle,
            artUrl: null,
            artCancellable: null,
            artImage: initialArtImage,
            artContentSquare: originArt?.content || null,
            artContentCircle: null,
            trackKey: `${player.title || ''}\n${player.artist || ''}`,
            busName: player.busName,
            flipDirection: 1,
            flip: null,
            artReady: true,
            pendingContent: undefined,
            ambientActor: null,
            backdrop,
            ambientLayer,
            vignetteLayer,
            ambientLuma: 0.25,
            accentPalette: originGlowColor
                ? [originGlowColor.split(',').map(v => Number(v.trim()))]
                : null,
            artFallbackIcon,
            artFrame,
            artWrapper,
            leftCol,
            rightBox,
            rightNormalBox,
            playerInfoBox,
            controls,
            seekSection,
            heroOrigin,
            deferInitialArt: Boolean(heroOrigin && initialArtImage),
            clockSection,
            clockLabel,
            clockFontSize,
            clockIs12h: null,
            dateLabel,
            lyricsScroll,
            lyricsBox,
            modeBarContainer,
            modeThumb,
            clockTabBtn,
            lyricsTabBtn,
            lyricsAvailable: false,
            lyricsHasTiming: false,
            lyricsOpen: false,
            lyricsTrackKey: null,
            lyricsData: null,
            lyricsIdleId: 0,
            lyricRows: [],
            activeLyricIndex: -1,
            lastScrolledY: null,
            lastPosUsec: player.position || 0,
            lastPosAt: player.positionUpdatedAt || GLib.get_monotonic_time(),
            lastRawPos: player.position || 0,
            titleLabel,
            artistLabel,
            eqBin,
            eqStatus: null,
            progOuter,
            progTrack,
            progFill,
            progThumb,
            progColor: originGlowColor || null,
            currentTimeLabel,
            totalTimeLabel,
            playPauseIcon,
            playPauseBtn,
            centerBox,
        };

        const sizeId = progOuter.connect('notify::width', () => {
            if (progOuter.get_width() <= 0) return;
            if (this._standbyRefs)
                this._updateStandbyProgress(this._standbyRefs.player.position, this._standbyRefs.player);
            progOuter.disconnect(sizeId);
        });

        standby.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if ((type === Clutter.EventType.BUTTON_PRESS && event.get_button() === 1)
                || type === Clutter.EventType.TOUCH_BEGIN) {
                const [x, y] = event.get_coords();
                const [barX, barY] = progOuter.get_transformed_position();
                const [barWidth, barHeight] = progOuter.get_transformed_size();
                if (progOuter.reactive && x >= barX && x <= barX + barWidth
                    && y >= barY - 6 && y <= barY + barHeight + 6) {
                    this._standbySeekDrag = { player: { ...this._standbyRefs.player }, position: 0 };
                    this._setThumbVisible(progThumb, true);
                    this._updateStandbySeek(event);
                    return Clutter.EVENT_STOP;
                }
            } else if ((type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1)
                || type === Clutter.EventType.TOUCH_END
                || type === Clutter.EventType.TOUCH_CANCEL) {
                if (this._standbySeekDrag) {
                    if (type !== Clutter.EventType.TOUCH_CANCEL)
                        this._updateStandbySeek(event);
                    this._finishStandbySeek(type !== Clutter.EventType.TOUCH_CANCEL);
                    return Clutter.EVENT_STOP;
                }
            } else if (type === Clutter.EventType.MOTION
                || type === Clutter.EventType.TOUCH_UPDATE) {
                if (this._standbySeekDrag) {
                    this._updateStandbySeek(event);
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        standby.connect('key-press-event', (_actor, event) => {
            const sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Escape) {
                this.closeStandby(true);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_space) {
                this._onControl('PlayPause');
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_l || sym === Clutter.KEY_L) {
                this._toggleStandbyLyrics();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._standbyStageKeyHandler = global.stage.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            const sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Escape) {
                this.closeStandby(true);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_space) {
                this._onControl('PlayPause');
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_l || sym === Clutter.KEY_L) {
                this._toggleStandbyLyrics();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        Main.layoutManager.addChrome(standby, { trackFullscreen: false });
        standby.grab_key_focus();

        this._updateStandbyClock();
        this._standbyClockTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (!this._standbyVisible) {
                this._standbyClockTimer = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._updateStandbyClock();
            return GLib.SOURCE_CONTINUE;
        });

        this.updateStandby(player);
        this._prefetchStandbyLyrics(this._standbyRefs);

        backdrop.ease({
            opacity: 255,
            duration: 420,
            mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            onComplete: () => {
                if (this._standbyVisible)
                    this.destroyPopup(false);
            },
        });

        if (heroOrigin) {
            artWrapper.set_scale(heroOrigin.scaleX, heroOrigin.scaleY);
            artWrapper.translation_x = heroOrigin.dx;
            artWrapper.translation_y = heroOrigin.dy;
            artWrapper.ease({
                scale_x: 1,
                scale_y: 1,
                translation_x: 0,
                translation_y: 0,
                duration: 460,
                mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                onComplete: () => {
                    if (!this._standbyVisible || !this._standbyRefs) return;
                    if (this._standbyRefs.deferInitialArt) {
                        this._standbyRefs.deferInitialArt = false;
                        const url = this._standbyRefs.player?.artUrl || '';
                        this._standbyRefs.artUrl = url;
                        if (url)
                            this._loadStandbyArt(url);
                    }
                },
            });

            rightBox.opacity = 0;
            rightBox.translation_x = -20;
            rightBox.translation_y = 10;
            rightBox.ease({
                opacity: 255,
                translation_x: 0,
                translation_y: 0,
                duration: 380,
                delay: 140,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });

            seekSection.opacity = 0;
            seekSection.translation_y = 16;
            seekSection.ease({
                opacity: 255,
                translation_y: 0,
                duration: 380,
                delay: 160,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            centerBox.opacity = 0;
            centerBox.set_scale(0.92, 0.92);
            centerBox.ease({
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                duration: 360,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    _drawStandbyVignette(area) {
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const luma = this._standbyRefs?.ambientLuma ?? 0.25;
        const palette = this._standbyRefs?.accentPalette;
        const maxDim = Math.max(width, height);

        // Multi-orb atmospheric aurora mesh derived from the album cover's palette
        if (palette?.length) {
            const c0 = palette[0];
            const c1 = palette[1] || c0;
            const c2 = palette[2] || c1;
            const lumaScale = Math.max(0.55, 1.0 - luma * 0.45);
            const orbs = [
                { x: width * 0.28, y: height * 0.46, r: maxDim * 0.54, rgb: c0, a: 0.36 * lumaScale },
                { x: width * 0.78, y: height * 0.26, r: maxDim * 0.58, rgb: c1, a: 0.28 * lumaScale },
                { x: width * 0.68, y: height * 0.84, r: maxDim * 0.50, rgb: c2, a: 0.22 * lumaScale },
            ];
            for (const orb of orbs) {
                const grad = new Cairo.RadialGradient(orb.x, orb.y, 0, orb.x, orb.y, orb.r);
                grad.addColorStopRGBA(0, orb.rgb[0] / 255, orb.rgb[1] / 255, orb.rgb[2] / 255, orb.a);
                grad.addColorStopRGBA(0.45, orb.rgb[0] / 255, orb.rgb[1] / 255, orb.rgb[2] / 255, orb.a * 0.42);
                grad.addColorStopRGBA(1, orb.rgb[0] / 255, orb.rgb[1] / 255, orb.rgb[2] / 255, 0);
                cr.setSource(grad);
                cr.paint();
            }
        }

        // Deep cinematic vignette scrim so edges stay rich OLED-dark and text stays crisp
        const centerDark = 0.28 + luma * 0.28;
        const midDark = 0.54 + luma * 0.18;
        const maxRadius = Math.hypot(width, height) * 0.62;
        const vignette = new Cairo.RadialGradient(
            width * 0.46, height * 0.48, maxRadius * 0.10,
            width * 0.5, height * 0.5, maxRadius);
        vignette.addColorStopRGBA(0, 0.02, 0.025, 0.045, centerDark);
        vignette.addColorStopRGBA(0.58, 0.02, 0.025, 0.045, midDark);
        vignette.addColorStopRGBA(1, 0.012, 0.015, 0.028, 0.90);
        cr.setSource(vignette);
        cr.paint();

        cr.$dispose();
    }

    _makeStandbyButton(iconName, iconSize, buttonSize, primary, accessibleName, callback, existingIcon = null) {
        const icon = existingIcon || new St.Icon({
            icon_name: iconName,
            style: `width: ${iconSize}px; height: ${iconSize}px; icon-size: ${iconSize}px;`,
            icon_size: iconSize,
        });
        const button = new St.Button({
            style_class: primary ? 'dinamic-standby-primary-button' : 'dinamic-standby-button',
            style: `padding: 0; width: ${buttonSize}px; height: ${buttonSize}px;`,
            child: icon,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: accessibleName,
        });
        button.set_pivot_point(0.5, 0.5);
        button.connect('button-press-event', () => {
            button.ease({ scale_x: 0.84, scale_y: 0.84, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('button-release-event', () => {
            button.ease({ scale_x: 1.08, scale_y: 1.08, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            button.ease({ scale_x: 1, scale_y: 1, duration: 220, delay: 100, mode: Clutter.AnimationMode.EASE_OUT_BACK });
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('clicked', callback);
        return button;
    }

    updateStandby(player) {
        if (!this._standbyVisible || !this._standbyRefs || !player) return;

        const refs = this._standbyRefs;
        refs.player = player;

        const title = player.title || 'Unknown';
        if (refs.titleLabel.text !== title)
            refs.titleLabel.text = title;

        const artist = player.artist || 'Unknown Artist';
        if (refs.artistLabel.text !== artist)
            refs.artistLabel.text = artist;

        refs.progOuter.reactive = Boolean(player.canSeek && player.trackId && player.trackLen > 0);
        refs.playPauseBtn.accessible_name = player.status === 'Playing' ? 'Pause' : 'Play';

        if (refs.eqStatus !== player.status) {
            refs.eqStatus = player.status;
            this._setStandbyEq(player.status === 'Playing');
        }

        const nextArtUrl = player.artUrl || '';
        const nextTrackKey = `${player.title || ''}\n${player.artist || ''}`;
        const artChanged = refs.artUrl !== nextArtUrl;
        const trackChanged = refs.busName === player.busName && refs.trackKey !== nextTrackKey;
        refs.busName = player.busName;
        refs.trackKey = nextTrackKey;

        if (trackChanged) {
            refs.artReady = !artChanged;
            refs.pendingContent = undefined;
            this._startStandbyArtFlip(refs);
            refs.lyricsData = null;
            refs.lyricsTrackKey = null;
            refs.lyricsAvailable = false;
            refs.activeLyricIndex = -1;
            this._prefetchStandbyLyrics(refs);
        }

        if (artChanged) {
            refs.artUrl = nextArtUrl;
            if (!refs.deferInitialArt)
                this._loadStandbyArt(nextArtUrl);
        }

        this._updateStandbyProgress(player.position, player);
    }

    _applyStandbyArtFrameStyle(refs, circle) {
        const radius = circle ? Math.round(refs.lyricArtSize / 2) : refs.artRadius;
        const glow = refs.progColor
            ? `, 0 0 42px rgba(${refs.progColor}, 0.20)`
            : '';
        refs.artFrame.set_style(`
            border-radius: ${radius}px;
            background-color: rgba(255, 255, 255, 0.04);
            box-shadow: 0 22px 54px rgba(0, 0, 0, 0.55)${glow};
        `);
    }

    _setModeBarVisible(refs, visible) {
        if (!refs?.modeBarContainer) return;
        const bar = refs.modeBarContainer;
        bar.remove_all_transitions();
        if (visible) {
            bar.visible = true;
            bar.translation_y = bar.opacity === 0 ? -10 : 0;
            bar.ease({
                opacity: 255,
                translation_y: 0,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            bar.ease({
                opacity: 0,
                translation_y: -10,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!refs.lyricsAvailable)
                        bar.visible = false;
                },
            });
        }
    }

    _toggleStandbyLyrics() {
        const refs = this._standbyRefs;
        if (!this._standbyVisible || !refs) return;
        if (!refs.lyricsOpen && !refs.lyricsAvailable) return;
        this._setStandbyLyricsOpen(!refs.lyricsOpen);
    }

    _setStandbyLyricsOpen(open) {
        const refs = this._standbyRefs;
        if (!this._standbyVisible || !refs || refs.lyricsOpen === open) return;
        if (open && !refs.lyricsAvailable) return;

        refs.lyricsOpen = open;
        refs.modeThumb.remove_all_transitions();
        refs.modeThumb.ease({
            translation_x: open ? 94 : 0,
            duration: 280,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        if (open) {
            refs.clockTabBtn.remove_style_class_name('dinamic-standby-mode-tab-active');
            refs.lyricsTabBtn.add_style_class_name('dinamic-standby-mode-tab-active');
        } else {
            refs.lyricsTabBtn.remove_style_class_name('dinamic-standby-mode-tab-active');
            refs.clockTabBtn.add_style_class_name('dinamic-standby-mode-tab-active');
        }

        const shiftX = (refs.artSize + refs.rightWidth) / 2 + refs.columnGap;
        const setCoverSize = (size, circle) => {
            refs.artWrapper.set_size(size, size);
            refs.artFrame.set_size(size, size);
            if (refs.artImage) {
                refs.artImage.set_size(size, size);
                const nextContent = circle
                    ? (refs.artContentCircle || refs.artContentSquare)
                    : refs.artContentSquare;
                if (nextContent)
                    refs.artImage.content = nextContent;
            }
            this._applyStandbyArtFrameStyle(refs, circle);
        };

        if (open) {
            // Stage 1: shrink & shape art into circle FIRST (clearing space below it)
            // and fade out clock; then glide track info + controls cleanly under the circle.
            refs.clockSection.remove_all_transitions();
            refs.clockSection.ease({
                opacity: 0,
                translation_y: -16,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (refs.lyricsOpen) {
                        refs.rightNormalBox.visible = false;
                        refs.clockSection.translation_y = 0;
                    }
                },
            });

            if (refs.playerInfoBox.get_parent() !== refs.leftCol) {
                refs.playerInfoBox.get_parent()?.remove_child(refs.playerInfoBox);
                refs.leftCol.add_child(refs.playerInfoBox);
            }

            const ratio = refs.artSize / refs.lyricArtSize;
            setCoverSize(refs.lyricArtSize, true);
            refs.artWrapper.remove_all_transitions();
            refs.artWrapper.set_scale(ratio, ratio);
            refs.artWrapper.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 280,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });

            refs.playerInfoBox.remove_all_transitions();
            refs.playerInfoBox.opacity = 255;
            refs.playerInfoBox.translation_x = shiftX;
            refs.playerInfoBox.translation_y = 0;
            refs.playerInfoBox.set_scale(1, 1);
            refs.playerInfoBox.ease({
                translation_x: 0,
                translation_y: 0,
                scale_x: 0.84,
                scale_y: 0.84,
                duration: 320,
                delay: 140,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });

            refs.lyricsScroll.remove_all_transitions();
            refs.lyricsScroll.visible = true;
            refs.lyricsScroll.opacity = 0;
            refs.lyricsScroll.translation_x = 24;
            refs.lyricsScroll.ease({
                opacity: 255,
                translation_x: 0,
                duration: 320,
                delay: 140,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });

            refs.lastScrolledY = null;
            this._scheduleStandbyLyricsScroll(refs);
            this._startStandbyLyricsSync();
        } else {
            this._stopStandbyLyricsSync();

            // Stage 1: fade lyrics out and glide track info + controls back to the right first
            refs.lyricsScroll.remove_all_transitions();
            refs.lyricsScroll.ease({
                opacity: 0,
                translation_x: 20,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!refs.lyricsOpen) {
                        refs.lyricsScroll.visible = false;
                        refs.lyricsScroll.translation_x = 0;
                    }
                },
            });

            refs.playerInfoBox.remove_all_transitions();
            refs.playerInfoBox.ease({
                translation_x: shiftX,
                scale_x: 1,
                scale_y: 1,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                onComplete: () => {
                    if (!this._standbyVisible || this._standbyRefs !== refs || refs.lyricsOpen)
                        return;

                    // Stage 2: dock info into right column, then smoothly expand cover back to square
                    if (refs.playerInfoBox.get_parent() !== refs.rightNormalBox) {
                        refs.playerInfoBox.get_parent()?.remove_child(refs.playerInfoBox);
                        refs.rightNormalBox.add_child(refs.playerInfoBox);
                    }
                    refs.rightNormalBox.visible = true;
                    refs.rightNormalBox.opacity = 255;
                    refs.playerInfoBox.translation_x = 0;
                    refs.playerInfoBox.translation_y = 0;
                    refs.playerInfoBox.set_scale(1, 1);

                    const ratio = refs.lyricArtSize / refs.artSize;
                    setCoverSize(refs.artSize, false);
                    refs.artWrapper.remove_all_transitions();
                    refs.artWrapper.set_scale(ratio, ratio);
                    refs.artWrapper.ease({
                        scale_x: 1,
                        scale_y: 1,
                        duration: 300,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });

                    refs.clockSection.remove_all_transitions();
                    refs.clockSection.opacity = 0;
                    refs.clockSection.translation_y = -16;
                    refs.clockSection.ease({
                        opacity: 255,
                        translation_y: 0,
                        duration: 280,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                },
            });
        }
    }

    async _prefetchStandbyLyrics(refs) {
        if (!refs || !this._onFetchLyrics) return;

        const targetKey = refs.trackKey;
        refs.lyricsTrackKey = targetKey;
        refs.lyricsData = null;
        refs.lyricsAvailable = false;
        refs.lyricRows = [];
        refs.activeLyricIndex = -1;

        let result = null;
        try {
            result = await this._onFetchLyrics(refs.player);
        } catch (_e) {}

        if (!this._standbyVisible || this._standbyRefs !== refs || refs.trackKey !== targetKey)
            return;

        refs.lyricsData = result;
        const hasLyrics = Boolean(result && result.lines?.length);
        refs.lyricsAvailable = hasLyrics;
        this._setModeBarVisible(refs, hasLyrics);

        if (!hasLyrics) {
            refs.lyricsBox.destroy_all_children();
            refs.lyricRows = [];
            if (refs.lyricsOpen)
                this._setStandbyLyricsOpen(false);
            return;
        }

        refs.lyricsBox.destroy_all_children();
        refs.lyricsBox.translation_y = 0;
        refs.lastScrolledY = null;
        refs.lyricRows = [];

        let lines = result.lines;
        let hasTiming = Boolean(result.synced);
        const trackLen = refs.player?.trackLen || 0;
        if (!hasTiming && trackLen > 0 && lines.length > 0) {
            // Estimate proportional timestamps for plain-text lyrics (weighted
            // for Thai/CJK/Latin spoken density so non-English lines pace naturally).
            const intro = Math.min(8_000_000, Math.round(trackLen * 0.04));
            const outro = Math.min(10_000_000, Math.round(trackLen * 0.05));
            const span = Math.max(1_000_000, trackLen - intro - outro);
            const lineWeight = text => {
                // Strip Thai combining vowel/tone marks so only base characters count
                const stripped = text.replace(/[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/g, '');
                let w = 0;
                for (const ch of stripped) {
                    const code = ch.codePointAt(0);
                    if (code >= 0x3040 && code <= 0xD7AF) w += 2.2;      // CJK / Kana / Hangul
                    else if (code >= 0x0E00 && code <= 0x0E7F) w += 1.3; // Thai base chars
                    else if (ch.trim()) w += 1.0;
                }
                return Math.max(6, w);
            };
            const weights = lines.map(l => lineWeight(l.text));
            const totalWeight = weights.reduce((a, b) => a + b, 0);
            let acc = 0;
            lines = lines.map((l, idx) => {
                const timeUsec = intro + Math.round((acc / totalWeight) * span);
                acc += weights[idx];
                return { timeUsec, text: l.text };
            });
            hasTiming = true;
        }
        refs.lyricsHasTiming = hasTiming;

        for (const line of lines) {
            const label = new St.Label({
                text: line.text,
                style_class: 'dinamic-standby-lyric-line',
                width: refs.rightWidth,
                style: `width: ${refs.rightWidth}px;`,
                x_align: Clutter.ActorAlign.START,
            });
            label.clutter_text.line_wrap = true;
            label.clutter_text.ellipsize = 0;

            refs.lyricsBox.add_child(label);
            refs.lyricRows.push({
                label,
                text: line.text,
                timeUsec: line.timeUsec,
            });
        }

        if (refs.lyricsOpen && hasTiming)
            this._scheduleStandbyLyricsScroll(refs);
    }

    _scheduleStandbyLyricsScroll(refs) {
        if (!refs) return;
        if (refs.lyricsIdleId) {
            GLib.source_remove(refs.lyricsIdleId);
            refs.lyricsIdleId = 0;
        }
        refs.lyricsIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            refs.lyricsIdleId = 0;
            if (this._standbyVisible && this._standbyRefs === refs && refs.lyricsOpen)
                this._syncStandbyLyricsHighlight(refs, true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _startStandbyLyricsSync() {
        if (this._standbyLyricsTimer) return;
        this._standbyLyricsTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            if (!this._standbyVisible || !this._standbyRefs?.lyricsOpen) {
                this._standbyLyricsTimer = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._syncStandbyLyricsHighlight(this._standbyRefs, false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopStandbyLyricsSync() {
        if (!this._standbyLyricsTimer) return;
        GLib.source_remove(this._standbyLyricsTimer);
        this._standbyLyricsTimer = 0;
    }

    _syncStandbyLyricsHighlight(refs, forceScroll) {
        if (!refs?.lyricsOpen || !refs.lyricsHasTiming || !refs.lyricRows.length)
            return;

        const player = refs.player;
        let posUsec = refs.lastPosUsec || 0;
        if (this._standbySeekDrag) {
            posUsec = this._standbySeekDrag.position;
        } else if (player?.status === 'Playing') {
            posUsec += Math.max(0, GLib.get_monotonic_time() - refs.lastPosAt);
        }

        // Sync cleanly to live playback position (250ms lookahead offsets audio buffer latency).
        const targetTime = posUsec + 250_000;
        let activeIndex = -1;
        for (let i = 0; i < refs.lyricRows.length; i++) {
            if (refs.lyricRows[i].timeUsec <= targetTime)
                activeIndex = i;
            else
                break;
        }

        if (activeIndex !== refs.activeLyricIndex) {
            if (refs.activeLyricIndex >= 0 && refs.lyricRows[refs.activeLyricIndex])
                refs.lyricRows[refs.activeLyricIndex].label.remove_style_class_name('dinamic-standby-lyric-active');

            refs.activeLyricIndex = activeIndex;
            if (activeIndex >= 0 && refs.lyricRows[activeIndex])
                refs.lyricRows[activeIndex].label.add_style_class_name('dinamic-standby-lyric-active');
        }

        // Smoothly glide the currently highlighted line right to the top of the panel.
        let targetY = 0;
        if (activeIndex >= 0 && refs.lyricRows[activeIndex]) {
            const row = refs.lyricRows[activeIndex];
            if (row.label.has_allocation?.() || row.label.y > 0)
                targetY = -Math.max(0, row.label.y - 8);
            else
                return;
        }

        if (forceScroll || refs.lastScrolledY === null || Math.abs(refs.lastScrolledY - targetY) > 1) {
            refs.lastScrolledY = targetY;
            refs.lyricsBox.remove_transition('translation-y');
            refs.lyricsBox.ease({
                translation_y: targetY,
                duration: forceScroll ? 240 : 400,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    _skipStandbyTrack(method) {
        if (this._standbyRefs)
            this._standbyRefs.flipDirection = method === 'Previous' ? -1 : 1;
        this._onControl(method);
    }

    _startStandbyArtFlip(refs) {
        const direction = refs.flipDirection || 1;
        refs.flipDirection = 1;

        const flip = { direction, phase: 'out' };
        refs.flip = flip;
        refs.artFrame.remove_transition('rotation-angle-y');
        refs.artFrame.ease({
            rotation_angle_y: direction * 90,
            duration: CONFIG.artFlipDuration,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (!this._standbyVisible || this._standbyRefs !== refs || refs.flip !== flip)
                    return;
                flip.phase = 'waiting';
                this._continueStandbyArtFlip(refs);
            },
        });
    }

    _continueStandbyArtFlip(refs) {
        const flip = refs.flip;
        if (!flip || flip.phase !== 'waiting' || !refs.artReady)
            return;

        if (refs.pendingContent !== undefined) {
            this._applyStandbyArtContent(refs, refs.pendingContent);
            refs.pendingContent = undefined;
        }

        flip.phase = 'in';
        refs.artFrame.remove_transition('rotation-angle-y');
        refs.artFrame.rotation_angle_y = -flip.direction * 90;
        refs.artFrame.ease({
            rotation_angle_y: 0,
            duration: CONFIG.artFlipDuration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (!this._standbyVisible || this._standbyRefs !== refs || refs.flip !== flip)
                    return;
                refs.artFrame.rotation_angle_y = 0;
                refs.flip = null;
            },
        });
    }

    _applyStandbyArtContent(refs, content) {
        if (!content) {
            if (refs.artImage) {
                refs.artImage.destroy();
                refs.artImage = null;
            }
            refs.artFallbackIcon.opacity = 255;
            return;
        }

        if (refs.artImage) {
            refs.artImage.content = content;
            refs.artImage.opacity = 255;
        } else {
            const size = refs.lyricsOpen ? refs.lyricArtSize : refs.artSize;
            const artImage = new Clutter.Actor({
                content,
                width: size,
                height: size,
                opacity: 0,
            });
            refs.artFrame.add_child(artImage);
            refs.artImage = artImage;
            artImage.ease({
                opacity: 255,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        refs.artFallbackIcon.opacity = 0;
    }

    _loadStandbyArt(artUrl) {
        const refs = this._standbyRefs;
        if (!refs) return;

        if (refs.artCancellable) {
            refs.artCancellable.cancel();
            refs.artCancellable = null;
        }

        const finishArt = content => {
            refs.artReady = true;
            if (refs.flip && refs.flip.phase !== 'in') {
                refs.pendingContent = content;
                this._continueStandbyArtFlip(refs);
            } else {
                this._applyStandbyArtContent(refs, content);
            }
        };

        const showFallback = () => {
            if (refs.ambientActor) {
                refs.ambientActor.destroy();
                refs.ambientActor = null;
            }
            refs.progColor = null;
            refs.accentPalette = null;
            refs.artContentSquare = null;
            refs.artContentCircle = null;
            this._applyStandbyArtFrameStyle(refs, refs.lyricsOpen);
            refs.vignetteLayer.queue_repaint();
            finishArt(null);
        };

        if (!artUrl) {
            showFallback();
            return;
        }

        let file = null;
        try {
            file = Gio.File.new_for_uri(artUrl);
        } catch (_e) {
            showFallback();
            return;
        }

        refs.artReady = false;
        const cancellable = new Gio.Cancellable();
        refs.artCancellable = cancellable;
        file.load_contents_async(cancellable, (f, res) => {
            if (cancellable.is_cancelled() || !this._standbyVisible || this._standbyRefs !== refs)
                return;

            let pixbuf = null;
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                if (ok && bytes) {
                    const loader = GdkPixbuf.PixbufLoader.new();
                    loader.write(bytes);
                    loader.close();
                    pixbuf = loader.get_pixbuf();
                }
            } catch (_e) {}

            if (!pixbuf) {
                showFallback();
                return;
            }

            const squareContent = this._createRoundedArtContent(pixbuf, refs.artSize, refs.artRadius);
            if (!squareContent) {
                showFallback();
                return;
            }
            const circleContent = this._createRoundedArtContent(pixbuf, refs.lyricArtSize, refs.lyricArtSize / 2);
            refs.artContentSquare = squareContent;
            refs.artContentCircle = circleContent || squareContent;
            const content = refs.lyricsOpen ? refs.artContentCircle : refs.artContentSquare;

            // Two-step bilinear downscale/upscale creates a smooth full-screen
            // ambient color wash without blocky artifacts; adapt opacity to cover
            // brightness so light/white covers don't wash out white text.
            const tiny = pixbuf.scale_simple(6, 6, GdkPixbuf.InterpType.BILINEAR);
            let avgLuma = 0.25;
            if (tiny) {
                const px = tiny.get_pixels();
                const stride = tiny.get_rowstride();
                const ch = tiny.get_n_channels();
                let sum = 0;
                for (let y = 0; y < 6; y++) {
                    for (let x = 0; x < 6; x++) {
                        const off = y * stride + x * ch;
                        sum += (0.299 * px[off] + 0.587 * px[off + 1] + 0.114 * px[off + 2]) / 255;
                    }
                }
                avgLuma = sum / 36;
            }
            refs.ambientLuma = avgLuma;
            const ambientOpacity = Math.round(Math.max(58, Math.min(148, 155 - avgLuma * 105)));

            const soft = tiny?.scale_simple(48, 48, GdkPixbuf.InterpType.BILINEAR);
            const ambientContent = soft ? this._createPixbufContent(soft) : null;
            if (ambientContent) {
                const oldAmbient = refs.ambientActor;
                const ambientActor = new Clutter.Actor({
                    content: ambientContent,
                    x_expand: true,
                    y_expand: true,
                    opacity: 0,
                });
                ambientActor.set_pivot_point(0.5, 0.5);
                ambientActor.set_scale(1.22, 1.22);
                refs.ambientLayer.add_child(ambientActor);
                refs.ambientActor = ambientActor;
                ambientActor.ease({
                    opacity: ambientOpacity,
                    duration: 460,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => oldAmbient?.destroy(),
                });

                // Subtle slow breathing drift keeps the ambient mesh feeling alive
                const driftForward = () => {
                    if (!this._standbyVisible || refs.ambientActor !== ambientActor || !ambientActor.get_parent())
                        return;
                    ambientActor.ease({
                        scale_x: 1.30,
                        scale_y: 1.30,
                        translation_x: 24,
                        translation_y: -18,
                        duration: 12000,
                        mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                        onComplete: () => driftBack(),
                    });
                };
                const driftBack = () => {
                    if (!this._standbyVisible || refs.ambientActor !== ambientActor || !ambientActor.get_parent())
                        return;
                    ambientActor.ease({
                        scale_x: 1.22,
                        scale_y: 1.22,
                        translation_x: -20,
                        translation_y: 16,
                        duration: 12000,
                        mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                        onComplete: () => driftForward(),
                    });
                };
                driftForward();
            }

            const palette = _getArtworkPalette(pixbuf);
            refs.accentPalette = palette;
            refs.progColor = palette[0]?.join(', ') || null;
            this._applyStandbyArtFrameStyle(refs, refs.lyricsOpen);
            this._updateStandbyProgress(refs.player.position, refs.player);
            refs.vignetteLayer.queue_repaint();

            finishArt(content);
        });
    }

    _updateStandbyClock() {
        const refs = this._standbyRefs;
        if (!refs) return;

        const now = GLib.DateTime.new_now_local();
        const is12h = this._interfaceSettings?.get_string('clock-format') === '12h';
        if (refs.clockIs12h !== is12h) {
            refs.clockIs12h = is12h;
            const size = is12h ? Math.round(refs.clockFontSize * 0.78) : refs.clockFontSize;
            refs.clockLabel.set_style(
                `font-size: ${size}px; font-weight: 700; letter-spacing: -3px; color: #ffffff; text-shadow: 0 10px 36px rgba(0, 0, 0, 0.50);`
            );
        }
        let timeText;
        if (is12h) {
            const ampm = (now.format('%p') || (now.get_hour() >= 12 ? 'PM' : 'AM')).trim().toUpperCase();
            timeText = `${now.format('%l:%M').trim()} ${ampm}`;
        } else {
            timeText = now.format('%H:%M');
        }
        const dateText = now.format('%A · %B %e').replace(/\s+/g, ' ').trim().toUpperCase();
        if (refs.clockLabel.text !== timeText)
            refs.clockLabel.text = timeText;
        if (refs.dateLabel.text !== dateText)
            refs.dateLabel.text = dateText;
    }

    _updateStandbyProgress(position, player) {
        const refs = this._standbyRefs;
        if (!refs || !player) return;

        refs.player = player;
        if (this._standbySeekDrag) {
            position = this._standbySeekDrag.position;
        } else if (Number.isFinite(position)) {
            const now = GLib.get_monotonic_time();
            const incoming = Math.max(0, position);
            const isQuantizedSec = incoming > 0 && (incoming % 1_000_000 === 0);
            const estimated = player.status === 'Playing'
                ? refs.lastPosUsec + Math.max(0, now - refs.lastPosAt)
                : refs.lastPosUsec;

            if (player.status !== 'Playing') {
                refs.lastPosUsec = incoming;
                refs.lastPosAt = now;
            } else if (isQuantizedSec) {
                // Browsers like Firefox/Zen truncate MPRIS Position to whole seconds.
                // Never snap backwards inside the same second; only resync on large
                // jumps (seeks) or gently nudge when the whole-second value advances.
                const diff = incoming - estimated;
                if (Math.abs(diff) > 1_400_000) {
                    refs.lastPosUsec = incoming + 350_000;
                    refs.lastPosAt = now;
                } else if (incoming !== refs.lastRawPos && incoming > estimated) {
                    refs.lastPosUsec = incoming + 250_000;
                    refs.lastPosAt = now;
                }
            } else if (Math.abs(incoming - estimated) > 350_000) {
                refs.lastPosUsec = incoming;
                refs.lastPosAt = now;
            } else {
                refs.lastPosUsec = Math.round(estimated * 0.35 + incoming * 0.65);
                refs.lastPosAt = now;
            }
            refs.lastRawPos = incoming;
        }
        const safePosition = Math.max(0, Number.isFinite(position) ? position : 0);

        if (player.trackLen > 0) {
            const frac = Math.min(1, safePosition / player.trackLen);
            const width = refs.progOuter.get_width() || 0;
            if (width > 0) {
                const radius = frac >= 0.995 ? '99px' : '99px 0 0 99px';
                refs.progFill.set_style(`width: ${Math.round(width * frac)}px; border-radius: ${radius};`);
                refs.progFill.visible = frac > 0;
                const thumbWidth = refs.progThumb.get_width() || 14;
                refs.progThumb.translation_x = Math.max(0, Math.min(
                    width - thumbWidth, width * frac - thumbWidth / 2));
            }
        }

        const formatted = this._formatTime(safePosition);
        if (refs.currentTimeLabel.text !== formatted)
            refs.currentTimeLabel.text = formatted;

        const remaining = player.trackLen > 0
            ? `−${this._formatTime(Math.max(0, player.trackLen - safePosition))}`
            : '0:00';
        if (refs.totalTimeLabel.text !== remaining)
            refs.totalTimeLabel.text = remaining;

        refs.playPauseIcon.icon_name = player.status === 'Playing'
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';

        if (refs.lyricsOpen)
            this._syncStandbyLyricsHighlight(refs, false);
    }

    _updateStandbySeek(event) {
        const refs = this._standbyRefs;
        if (!refs || !this._standbySeekDrag) return;

        const [x] = event.get_coords();
        const [left] = refs.progOuter.get_transformed_position();
        const [width] = refs.progOuter.get_transformed_size();
        const { player } = this._standbySeekDrag;
        const fraction = Math.max(0, Math.min(1, (x - left) / Math.max(1, width)));
        this._standbySeekDrag.position = Math.min(player.trackLen - 1, Math.round(fraction * player.trackLen));
        this._updateStandbyProgress(this._standbySeekDrag.position, player);
    }

    async _finishStandbySeek(commit) {
        const seek = this._standbySeekDrag;
        this._standbySeekDrag = null;
        if (!this._standbyRefs?.progOuter?.hover)
            this._setThumbVisible(this._standbyRefs?.progThumb, false);
        if (!seek) return;

        const success = commit && await this._onSeek?.(seek.position, seek.player);
        const player = this._standbyRefs?.player;
        if (this._standbyVisible && player?.busName === seek.player.busName
            && player.trackId === seek.player.trackId)
            this._updateStandbyProgress(success ? seek.position : player.position, player);
    }

    _setStandbyEq(isPlaying) {
        this._clearStandbyEq();
        const refs = this._standbyRefs;
        if (!refs) return;

        const barBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'spacing: 3px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const lowScales = [0.25, 0.35, 0.50, 0.30, 0.20];
        const restingScales = [0.25, 0.45, 0.65, 0.45, 0.25];
        const bars = [];

        for (let i = 0; i < lowScales.length; i++) {
            const bar = new St.Widget({
                style_class: 'dinamic-status-bar',
                style: 'width: 4px; height: 26px;',
                y_align: Clutter.ActorAlign.CENTER,
                opacity: i === 0 || i === lowScales.length - 1 ? 210 : 255,
            });
            bar.set_pivot_point(0.5, 0.5);
            bar.set_scale(1, isPlaying ? lowScales[i] : restingScales[i]);
            bars.push(bar);
            barBox.add_child(bar);
        }

        this._standbyEqBars = bars;
        this._standbyEqPlaying = isPlaying;
        refs.eqBin.set_child(barBox);

        if (isPlaying) {
            if (this._audioAvailable)
                this._syncAudioVisualizer();
            else
                this._animateFallbackBars(bars, false);
        } else {
            this._syncAudioVisualizer();
        }
    }

    _clearStandbyEq() {
        this._standbyEqActive = false;
        this._standbyEqPlaying = false;
        this._standbyEqBars = null;
        this._standbyEqTimers.forEach(id => GLib.source_remove(id));
        this._standbyEqTimers = [];
        this._syncAudioVisualizer();
    }

    closeStandby(animate = true, restorePopup = true) {
        if (!this._standby) return;

        this._standbyVisible = false;
        this._standbySeekDrag = null;
        this._clearStandbyEq();
        this._stopStandbyLyricsSync();

        if (this._standbyClockTimer) {
            GLib.source_remove(this._standbyClockTimer);
            this._standbyClockTimer = 0;
        }
        if (this._standbyStageKeyHandler) {
            global.stage.disconnect(this._standbyStageKeyHandler);
            this._standbyStageKeyHandler = 0;
        }
        if (this._standbyRefs?.lyricsIdleId) {
            GLib.source_remove(this._standbyRefs.lyricsIdleId);
            this._standbyRefs.lyricsIdleId = 0;
        }
        if (this._standbyRefs?.artCancellable) {
            this._standbyRefs.artCancellable.cancel();
            this._standbyRefs.artCancellable = null;
        }

        const standby = this._standby;
        const refs = this._standbyRefs;
        this._standby = null;
        this._standbyRefs = null;
        refs?.ambientActor?.remove_all_transitions();

        if (animate && CONFIG.animCloseDuration > 0 && refs) {
            let target = refs.heroOrigin;
            let restoredPopup = false;

            if (restorePopup) {
                const hadPopup = this._popupVisible && this._popup;
                if (!hadPopup)
                    this._onRestorePopup?.();
                if (this._popupVisible && this._popup) {
                    restoredPopup = true;
                    // Keep the closing StandBy layer above the restored popup
                    // while the large cover docks back into the popup's art slot.
                    standby.get_parent()?.set_child_above_sibling(standby, null);
                    if (this._artFrame)
                        this._artFrame.opacity = 0;

                    if (!hadPopup) {
                        this._popup.opacity = 0;
                        this._popup.ease({
                            opacity: 255,
                            duration: 240,
                            delay: 120,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        });
                    }
                    if (!this._closeTimer)
                        this._scheduleClose(CONFIG.autoCloseDelay);

                    const [px, py] = this._popup.get_position();
                    const targetCx = px + 22 + 132 / 2;
                    const targetCy = py + CONFIG.height / 2;
                    target = {
                        scaleX: 132 / refs.artSize,
                        scaleY: 132 / refs.artSize,
                        dx: targetCx - refs.destCx,
                        dy: targetCy - refs.destCy,
                    };
                }
            }

            refs.artFrame.ease({
                scale_x: 1,
                scale_y: 1,
                rotation_angle_y: 0,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            refs.rightBox.ease({
                opacity: 0,
                translation_x: -16,
                translation_y: 8,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
            });
            if (refs.lyricsOpen) {
                refs.playerInfoBox.ease({
                    opacity: 0,
                    duration: 140,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                });
            }
            refs.seekSection.ease({
                opacity: 0,
                translation_y: 10,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
            });
            refs.modeBarContainer.ease({
                opacity: 0,
                translation_y: -10,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
            });
            refs.backdrop.ease({
                opacity: 0,
                duration: 360,
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            });

            if (target) {
                refs.artWrapper.ease({
                    scale_x: target.scaleX,
                    scale_y: target.scaleY,
                    translation_x: target.dx,
                    translation_y: target.dy,
                    duration: 400,
                    mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                    onComplete: () => {
                        if (restoredPopup && this._artFrame)
                            this._artFrame.opacity = 255;
                        this._removeStandby(standby);
                    },
                });
                if (!restoredPopup) {
                    refs.artWrapper.ease({
                        opacity: 0,
                        duration: 120,
                        delay: 240,
                        mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    });
                }
            } else {
                refs.centerBox.ease({
                    scale_x: 0.94,
                    scale_y: 0.94,
                    opacity: 0,
                    duration: 220,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => this._removeStandby(standby),
                });
            }
        } else {
            if (this._artFrame)
                this._artFrame.opacity = 255;
            this._removeStandby(standby);
        }
    }

    _removeStandby(actor = this._standby) {
        if (!actor) return;
        if (actor === this._standby) {
            this._standby = null;
            this._standbyRefs = null;
            this._standbyVisible = false;
        }
        if (actor.get_parent())
            Main.layoutManager.removeChrome(actor);
        actor.destroy();
    }

    _formatTime(usec) {
        if (!usec || usec <= 0) return '0:00';

        const sec = Math.floor(usec / 1_000_000);
        return `${Math.floor(sec / 60)}:${(sec % 60).toString().padStart(2, '0')}`;
    }
}
