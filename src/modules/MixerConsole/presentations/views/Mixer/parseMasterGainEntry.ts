import { resolveLevelArgument, TRACK_FADER_LAW } from '#/utils/audioLevelLaw';

/** Whether an entry gives back the text its dialog opened with, typed with either minus sign. */
export const isUnchangedEntry = (input: string, initialValue: string): boolean =>
    input.replace('−', '-') === initialValue.replace('−', '-');

/** Interprets one entered master-fader level as a linear gain. */
export function parseMasterGainEntry(input: string): number | null {
    // A level copied from a readout carries a true minus sign.
    const text = input.trim().replace('−', '-');
    if (/^-(?:inf|infinity|∞)(?:\s*dB)?$/iu.test(text)) {
        return 0;
    }
    const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\s*dB)?$/iu.exec(text);
    if (!match) {
        return null;
    }
    const result = resolveLevelArgument({ absoluteDb: Number(match[1]) }, 0, TRACK_FADER_LAW);
    return result.ok ? result.linear : null;
}
