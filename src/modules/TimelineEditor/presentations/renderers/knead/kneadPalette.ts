import { resolveToken } from '#/utils/UI/resolveToken';
import { mixOklab, type Rgba } from '#/utils/UI/signalInk';

import { opaque, toCss } from '../waveform/waveformPalette';

const NOTE_SHARE_OF_COLOR = 0.62;
const CACHE_LIMIT = 32;

export type KneadTokens = {
    row: string;
    rowShaded: string;
    lineRow: string;
    lineSnap: string;
    lineBeat: string;
    lineBar: string;
    lane: string;
    gap: string;
    ink: string;
    ruler: string;
    noteInk: string;
    noteGround: string;
    curveOnFill: string;
    softShare: string;
    edgeShare: string;
    fineLineWidth: string;
};

export type KneadPalette = {
    tokens: KneadTokens;
    /** The clip's colour as notes and their lines are drawn. */
    line: string;
    /** The quiet line colour over each ground. */
    softOnRow: string;
    softOnShadedRow: string;
    softOnLane: string;
    edge: string;
    quietEdge: string;
    /** A note's body, from the ground at 0 to the line colour at 1. */
    fill: (strength: number) => string;
};

export function readKneadTokens(): KneadTokens {
    return {
        row: resolveToken('--color-piano-roll-row', '#141210'),
        rowShaded: resolveToken('--color-piano-roll-row-shaded', '#060505'),
        lineRow: resolveToken('--color-piano-roll-line-row', 'rgba(255, 240, 218, 0.05)'),
        lineSnap: resolveToken('--color-piano-roll-line-snap', 'rgba(255, 240, 218, 0.03)'),
        lineBeat: resolveToken('--color-piano-roll-line-beat', 'rgba(255, 240, 218, 0.09)'),
        lineBar: resolveToken('--color-piano-roll-line-bar', 'rgba(255, 240, 218, 0.24)'),
        lane: resolveToken('--color-piano-roll-lane', '#0a0908'),
        gap: resolveToken('--color-piano-roll-gap', '#000000'),
        ink: resolveToken('--color-piano-roll-ink', '#f0ece7'),
        ruler: resolveToken('--color-piano-roll-ruler', '#080707'),
        noteInk: resolveToken('--color-piano-roll-note-ink', '#fff0d6'),
        noteGround: resolveToken('--color-piano-roll-note-ground', '#0b0908'),
        curveOnFill: resolveToken('--color-knead-curve-on-fill', '#0b0908'),
        softShare: resolveToken('--knead-soft-share', '58%'),
        edgeShare: resolveToken('--knead-note-edge-share', '82%'),
        fineLineWidth: resolveToken('--piano-roll-fine-line-width', '1px'),
    };
}

export function buildKneadPalette(color: string, tokens: KneadTokens): KneadPalette {
    const line = mixOklab(opaque(color, '#5a9673'), NOTE_SHARE_OF_COLOR, opaque(tokens.noteInk, '#fff0d6'));
    const ground = opaque(tokens.noteGround, '#0b0908');
    const softShare = parseFloat(tokens.softShare) / 100;
    const over = (share: number, under: Rgba): string => toCss(mixOklab(line, share, under));
    const fills = new Map<number, string>();

    return {
        tokens,
        line: toCss(line),
        softOnRow: over(softShare, opaque(tokens.row, '#141210')),
        softOnShadedRow: over(softShare, opaque(tokens.rowShaded, '#060505')),
        softOnLane: over(softShare, opaque(tokens.lane, '#0a0908')),
        edge: over(parseFloat(tokens.edgeShare) / 100, ground),
        quietEdge: over(softShare, ground),
        fill: (strength) => {
            let fill = fills.get(strength);
            if (fill === undefined) {
                fill = over(strength, ground);
                fills.set(strength, fill);
            }
            return fill;
        },
    };
}

const paletteCache = new Map<string, KneadPalette>();

export function getKneadPalette(color: string): KneadPalette {
    const tokens = readKneadTokens();
    const key = [color, ...Object.values(tokens)].join('|');
    const cached = paletteCache.get(key);
    if (cached) {
        return cached;
    }

    if (paletteCache.size >= CACHE_LIMIT) {
        paletteCache.clear();
    }
    const palette = buildKneadPalette(color, tokens);
    paletteCache.set(key, palette);
    return palette;
}
