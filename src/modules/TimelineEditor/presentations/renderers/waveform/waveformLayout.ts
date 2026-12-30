import { RULER_HEIGHT } from '../../helpers/pianoRollConstants';

export const GAIN_STRIP_HEIGHT = 47;
export const ZERO_DB_OFFSET = 14;
export const PIXELS_PER_DB = 3.2;
/** The share of half the wave height a full-scale sample reaches. */
export const FULL_LEVEL_SHARE = 0.8;

const MIN_WAVE_HEIGHT = 60;

export type WaveformLayout = {
    height: number;
    waveTop: number;
    waveHeight: number;
    middle: number;
    halfLevel: number;
    /** Null when the strip would squeeze the wave too far. */
    gainTop: number | null;
};

export function resolveWaveformLayout(height: number): WaveformLayout {
    let waveHeight = height - RULER_HEIGHT - GAIN_STRIP_HEIGHT;
    let gainTop: number | null = height - GAIN_STRIP_HEIGHT;
    if (waveHeight < MIN_WAVE_HEIGHT) {
        waveHeight = height - RULER_HEIGHT;
        gainTop = null;
    }

    return {
        height,
        waveTop: RULER_HEIGHT,
        waveHeight,
        middle: RULER_HEIGHT + waveHeight / 2,
        halfLevel: (waveHeight / 2) * FULL_LEVEL_SHARE,
        gainTop,
    };
}

export function isInWaveBand(layout: WaveformLayout, y: number): boolean {
    return y >= layout.waveTop && (layout.gainTop === null || y < layout.gainTop);
}
