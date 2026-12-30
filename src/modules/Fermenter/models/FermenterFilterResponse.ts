import { type FermenterFilterBehaviour, type FermenterFilterGain } from './FermenterFilterGain';
import { FILTER_MODEL, filterModelOf, filterModeOf } from './FermenterFilterType';
import { formantGain } from './FermenterFormantGain';
import { diodeBehaviour, moogBehaviour } from './FermenterLadderGain';
import { DEFAULT_PATCH, type FermenterPatch } from './FermenterPatch';
import { ms20Gain, semGain, svfGain } from './FermenterSvfGain';

export type FermenterFilterSetting = Pick<
    FermenterPatch,
    'filterModel' | 'filterMode' | 'filterCutoff' | 'filterResonance'
>;

/** The levels in dB at the frequencies asked for, under the same three states as the filter's behaviour. */
export type FermenterFilterResponse =
    { kind: 'response' | 'selfOscillating'; levels: Float32Array } | { kind: 'noCurve' };

/** The level that stands for silence. */
export const FILTER_LEVEL_FLOOR_DB = -120;

/** The patch values the filter's controls set. */
type FermenterFilterValueId = keyof FermenterFilterSetting | 'filterDrive' | 'filterEnvAmount' | 'filterKeytrack';

/** A stored value that is no finite number counts as the parameter's default. */
export function readableFilterValue(id: FermenterFilterValueId, stored: number): number {
    if (Number.isFinite(stored)) {
        return stored;
    }
    return DEFAULT_PATCH[id];
}

function linear(gain: FermenterFilterGain): FermenterFilterBehaviour {
    return { kind: 'response', gain };
}

/**
 * What the chosen model does with a quiet signal, for the patch as it is set: envelope, LFO, key tracking and
 * slide are left out, and so is the gain drive adds. Cutoff and resonance are held to the range the voice
 * passes on to every model (`voice.rs`).
 */
function filterBehaviour(setting: FermenterFilterSetting): FermenterFilterBehaviour {
    const model = filterModelOf(readableFilterValue('filterModel', setting.filterModel));
    const mode = filterModeOf(readableFilterValue('filterMode', setting.filterMode));
    const cutoff = Math.min(20_000, Math.max(20, readableFilterValue('filterCutoff', setting.filterCutoff)));
    const resonance = Math.min(20, Math.max(0.5, readableFilterValue('filterResonance', setting.filterResonance)));

    switch (model) {
        case FILTER_MODEL.moog:
            return moogBehaviour(cutoff, resonance);
        case FILTER_MODEL.diode:
            return diodeBehaviour(cutoff, resonance);
        case FILTER_MODEL.formant:
            return linear(formantGain(cutoff, resonance));
        case FILTER_MODEL.ms20:
            return linear(ms20Gain(cutoff, resonance));
        case FILTER_MODEL.sem:
            return linear(semGain(mode, cutoff, resonance));
        default:
            return linear(svfGain(mode, cutoff, resonance));
    }
}

export function filterLevels(
    behaviour: FermenterFilterBehaviour,
    frequencies: readonly number[]
): FermenterFilterResponse {
    if (behaviour.kind === 'noCurve') {
        return behaviour;
    }

    const levels = Float32Array.from(frequencies, (frequency) =>
        Math.max(FILTER_LEVEL_FLOOR_DB, 20 * Math.log10(behaviour.gain(frequency)))
    );
    return { kind: behaviour.kind, levels };
}

export function fermenterFilterResponse(
    setting: FermenterFilterSetting,
    frequencies: readonly number[]
): FermenterFilterResponse {
    return filterLevels(filterBehaviour(setting), frequencies);
}

/** A ladder past the edge of ringing has no response of its own: it sounds without an input. */
export function filterRingsByItself(setting: FermenterFilterSetting): boolean {
    return fermenterFilterResponse(setting, []).kind !== 'response';
}
