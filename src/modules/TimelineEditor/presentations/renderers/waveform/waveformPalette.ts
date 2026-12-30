import { resolveToken } from '#/utils/UI/resolveToken';
import { clampRgba, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

const WAVE_SHARE_OF_COLOR = 0.62;
const ENVELOPE_AREA_ALPHA = 0.14;
const CACHE_LIMIT = 32;

export type WaveformTokens = {
    row: string;
    rowShaded: string;
    lineBar: string;
    lineBeat: string;
    lane: string;
    noteInk: string;
    ink: string;
    ruler: string;
    gap: string;
    restShare: string;
};

export type WaveformPalette = {
    row: string;
    rowShaded: string;
    lineBar: string;
    lineBeat: string;
    lane: string;
    ruler: string;
    gap: string;
    wave: string;
    dimInside: string;
    dimOutside: string;
    envelopeArea: string;
    ink: string;
    label: string;
    fade: string;
    edge: string;
    markerLine: string;
};

export function readWaveformTokens(): WaveformTokens {
    return {
        row: resolveToken('--color-piano-roll-row', '#141210'),
        rowShaded: resolveToken('--color-piano-roll-row-shaded', '#060505'),
        lineBar: resolveToken('--color-piano-roll-line-bar', 'rgba(255, 240, 218, 0.24)'),
        lineBeat: resolveToken('--color-piano-roll-line-beat', 'rgba(255, 240, 218, 0.09)'),
        lane: resolveToken('--color-piano-roll-lane', '#0a0908'),
        noteInk: resolveToken('--color-piano-roll-note-ink', '#fff0d6'),
        ink: resolveToken('--color-piano-roll-ink', '#f0ece7'),
        ruler: resolveToken('--color-piano-roll-ruler', '#080707'),
        gap: resolveToken('--color-piano-roll-gap', '#000000'),
        restShare: resolveToken('--waveform-rest-share', '30%'),
    };
}

function opaque(color: string, fallback: string): Rgba {
    return clampRgba(parseCssColor(color) ?? parseCssColor(fallback) ?? [0, 0, 0, 1]);
}

function toCss(color: Rgba, alpha = 1): string {
    const [red, green, blue] = clampRgba(color);
    const channels = `${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)}`;
    if (alpha < 1) {
        return `rgba(${channels}, ${alpha})`;
    }
    return `rgb(${channels})`;
}

/** `top` at `share` over an opaque `ground`. */
function over(top: Rgba, share: number, ground: Rgba): string {
    const blend = (index: 0 | 1 | 2): number => top[index] * share + ground[index] * (1 - share);
    return toCss([blend(0), blend(1), blend(2), 1]);
}

export function buildWaveformPalette(color: string, tokens: WaveformTokens): WaveformPalette {
    const row = opaque(tokens.row, '#141210');
    const rowShaded = opaque(tokens.rowShaded, '#060505');
    const ink = opaque(tokens.ink, '#f0ece7');
    const wave = mixOklab(opaque(color, '#5a9673'), WAVE_SHARE_OF_COLOR, opaque(tokens.noteInk, '#fff0d6'));
    const restShare = parseFloat(tokens.restShare) / 100;

    return {
        row: tokens.row,
        rowShaded: tokens.rowShaded,
        lineBar: tokens.lineBar,
        lineBeat: tokens.lineBeat,
        lane: tokens.lane,
        ruler: tokens.ruler,
        gap: tokens.gap,
        wave: toCss(wave),
        dimInside: over(wave, restShare, row),
        dimOutside: over(wave, restShare, rowShaded),
        envelopeArea: toCss(wave, ENVELOPE_AREA_ALPHA),
        ink: toCss(ink),
        label: over(ink, 0.8, row),
        fade: over(ink, 0.8, row),
        edge: over(ink, 0.65, row),
        markerLine: over(ink, 0.52, row),
    };
}

const paletteCache = new Map<string, WaveformPalette>();

export function getWaveformPalette(color: string): WaveformPalette {
    const tokens = readWaveformTokens();
    const key = [color, ...Object.values(tokens)].join('|');
    const cached = paletteCache.get(key);
    if (cached) {
        return cached;
    }

    if (paletteCache.size >= CACHE_LIMIT) {
        paletteCache.clear();
    }
    const palette = buildWaveformPalette(color, tokens);
    paletteCache.set(key, palette);
    return palette;
}
