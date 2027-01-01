import { formatGainDb } from '#/utils/audioLevelLaw';

// What each Stage knob prints. The laws are the engine's: how far Tone tilts, how Attack and Release scale
// time, and how deep a Vibrato position swings.

/** The most Tone lifts the highs, in dB, at either end of its travel; the lows move the other way. */
const TONE_TILT_DB = 6;

export function percentText(value: number): string {
    return `${Math.round(value * 100)}%`;
}

export function vibratoText(value: number, depthMaxCents: number): string {
    return `${Math.round(value * depthMaxCents)} ct`;
}

export function toneText(value: number): string {
    const tilt = (value - 0.5) * 2 * TONE_TILT_DB;
    const sign = tilt > 0 ? '+' : '';
    return `${sign}${tilt.toFixed(1).replaceAll('-', '−')} dB`;
}

/** The time multiplier of Attack and Release: a quarter at the bottom, four times at the top. */
export function timeScaleText(value: number, fractionDigits = 1): string {
    return `${(2 ** ((value - 0.5) * 4)).toFixed(fractionDigits)}×`;
}

export function levelText(gain: number): string {
    return `${formatGainDb(gain).replaceAll('-', '−')} dB`;
}

/** A pan from -1 to 1, as the mixer writes one. */
export function panText(pan: number): string {
    const percent = Math.round(pan * 100);
    if (percent === 0) {
        return 'C';
    }
    return percent > 0 ? `R${percent}` : `L${-percent}`;
}

/** The same pan in words, as a screen reader says it. */
export function spokenPanText(pan: number): string {
    const percent = Math.round(pan * 100);
    if (percent === 0) {
        return 'Centre';
    }
    return percent > 0 ? `Right ${percent}%` : `Left ${-percent}%`;
}
