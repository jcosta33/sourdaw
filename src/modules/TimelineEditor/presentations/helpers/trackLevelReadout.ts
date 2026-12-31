import {
    clampFaderGain,
    FADER_MAX_GAIN,
    faderPositionToValue,
    faderValueToPosition,
    resolveLevelArgument,
    TRACK_FADER_LAW,
} from '#/utils/audioLevelLaw';
import { readTypedDecibels } from '#/utils/typedDecibels';

/** Top of the level controls' travel; their value is a position on the fader law, not a gain. */
export const GAIN_POSITION_MAX = 100;

/** A gain above the fader ceiling sits at the top of the travel. */
export function gainToPosition(gain: number): number {
    return faderValueToPosition(gain, 0, FADER_MAX_GAIN, 'gain') * GAIN_POSITION_MAX;
}

/**
 * The position a slider holds for a gain. A slider steps from a value off its step grid to the grid line beside it,
 * so the float residue of the round trip would have it step back onto the level it already holds.
 */
export function gainToSliderPosition(gain: number): number {
    return Number(gainToPosition(gain).toFixed(6));
}

/** Twelve digits drop the float residue of the round trip, so unity reads back as exactly 1. */
export function positionToGain(position: number): number {
    const gain = faderPositionToValue(position / GAIN_POSITION_MAX, 0, FADER_MAX_GAIN, 'gain');
    return clampFaderGain(Number(gain.toPrecision(12)));
}

export const UNITY_GAIN_POSITION = gainToPosition(1);

/** A typed level in dB, or `-inf` for silence, as a position on the travel; `null` refuses it. */
export function parseGainEntry(input: string): number | null {
    const decibels = readTypedDecibels(input);
    if (decibels === null) {
        return null;
    }
    if (decibels === Number.NEGATIVE_INFINITY) {
        return 0;
    }
    const result = resolveLevelArgument({ absoluteDb: decibels }, 0, TRACK_FADER_LAW);
    if (!result.ok) {
        return null;
    }
    return gainToPosition(result.linear);
}

export function formatPan(pan: number): string {
    const shown = Math.round(pan * 10) / 10;
    if (shown === 0) {
        return 'C';
    }
    if (shown > 0) {
        return `R${shown}`;
    }
    return `L${Math.abs(shown)}`;
}

/** A typed pan as `C`, `L10`, `R10` or a signed number; `null` refuses it. */
export function parsePanEntry(input: string): number | null {
    const text = input.trim();
    if (/^c$/iu.test(text)) {
        return 0;
    }
    const sided = /^([lr])\s*(\d+(?:\.\d*)?|\.\d+)$/iu.exec(text);
    if (sided) {
        const amount = Number(sided[2]);
        const isLeft = sided[1] === 'L' || sided[1] === 'l';
        if (isLeft && amount > 0) {
            return -amount;
        }
        return amount;
    }
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(text)) {
        return null;
    }
    return Number(text);
}
