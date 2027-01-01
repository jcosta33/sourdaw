import { createStore } from '#/infra/store/createStore';
import {
    AutomergeStorageWriteConflictError,
    createAutomergeStorage,
    hasForeignPendingAutomergeStorageWrites,
    hasOwnedPendingAutomergeStorageWrites,
    isAutomergeStorageMutationOwned,
} from '#/infra/store/storage/createAutomergeStorage';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { defaultTransportState, type TransportState } from '../models/TransportState';

import {
    captureTempoWriteMetadata,
    hasPendingTempoClockIntent,
    tempoWriteIntentsMatch,
    type TempoWriteIntent,
} from './tempoWriteIntent';

export { defaultTransportState, type TransportState };

const DOC_PREFIX_ROOT = 'root';
export const MIN_TEMPO = 20;
export const MAX_TEMPO = 300;

/**
 * Tempo assumed when no transport state exists yet (a cold start, a detached
 * projector, an import before the project loads). Every `?? tempo` default in
 * the module reads this so all such paths assume the same fallback BPM.
 */
export { DEFAULT_TEMPO_BPM } from '#/utils/tempoDefaults';
const MIN_TIME_SIGNATURE_NUMERATOR = 1;
const MAX_TIME_SIGNATURE_NUMERATOR = 32;
const MIN_BARS = 1;
const MAX_BARS = 8;
/**
 * Shared with `setMasterGain`'s `[0, MAX_MASTER_GAIN]` write contract —
 * hydration must not accept a value the engine cannot express.
 * `MasterChannelStrip` derives its dB readout and fader position from this
 * same ceiling. `masterGain` is a 0–100 scale where 100 is true unity (linear
 * gain 1.0, 0 dBFS) — the engine divides by 100 before handing the value to
 * `GainNode.gain` — so the ceiling here is the track fader's own
 * {@link FADER_MAX_GAIN} headroom expressed on that 0–100 scale, keeping the
 * master fader's travel and the track fader's travel the same shape.
 */
export const MAX_MASTER_GAIN = 100 * FADER_MAX_GAIN;

const RUNTIME_TRANSPORT_KEYS = [
    'isPlaying',
    'isRecording',
    'overdubEnabled',
    'playheadPosition',
    'scheduleGrainMs',
] as const;

const DURABLE_TRANSPORT_KEYS = [
    'tempo',
    'timeSignatureNumerator',
    'timeSignatureDenominator',
    'isLooping',
    'loopStart',
    'loopEnd',
    'metronomeEnabled',
    'metronomeVolume',
    'punchInEnabled',
    'punchInBeat',
    'punchOutBeat',
    'countInEnabled',
    'countInBars',
    'preRollEnabled',
    'preRollBars',
    'masterGain',
] as const;

const TRANSPORT_STATE_KEYS = [...RUNTIME_TRANSPORT_KEYS, ...DURABLE_TRANSPORT_KEYS] as const;

type OwnValue = { found: true; value: unknown } | { found: false };

type ApplyDurableFieldInput<TValue> = {
    source: object;
    key: (typeof DURABLE_TRANSPORT_KEYS)[number];
    is_valid: (value: unknown) => value is TValue;
    assign_value: (value: TValue) => void;
};

type GetOwnValueInput = {
    value: object;
    key: string;
};

type HasExactKeysInput = {
    value: object;
    keys: readonly string[];
};

type HasTransportStateValuesInput = {
    value: object;
    state: TransportState;
};

function create_default_transport_state(): TransportState {
    return { ...defaultTransportState };
}

function is_transport_object(value: unknown): value is object {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function get_own_value(input: GetOwnValueInput): OwnValue {
    const descriptor = Object.getOwnPropertyDescriptor(input.value, input.key);
    if (!descriptor) {
        return { found: false };
    }

    if (!('value' in descriptor)) {
        return { found: true, value: undefined };
    }

    return { found: true, value: descriptor.value };
}

function has_exact_keys(input: HasExactKeysInput): boolean {
    const value_keys = Object.keys(input.value);
    return value_keys.length === input.keys.length && input.keys.every((key) => Object.hasOwn(input.value, key));
}

function is_finite_number(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function is_valid_tempo(value: unknown): value is number {
    return is_finite_number(value) && value >= MIN_TEMPO && value <= MAX_TEMPO;
}

function is_valid_time_signature_numerator(value: unknown): value is number {
    return (
        is_finite_number(value) &&
        Number.isInteger(value) &&
        value >= MIN_TIME_SIGNATURE_NUMERATOR &&
        value <= MAX_TIME_SIGNATURE_NUMERATOR
    );
}

function is_valid_time_signature_denominator(value: unknown): value is number {
    return value === 2 || value === 4 || value === 8 || value === 16;
}

function is_boolean(value: unknown): value is boolean {
    return typeof value === 'boolean';
}

function is_non_negative_finite_number(value: unknown): value is number {
    return is_finite_number(value) && value >= 0;
}

function is_valid_master_gain(value: unknown): value is number {
    return is_finite_number(value) && value >= 0 && value <= MAX_MASTER_GAIN;
}

function is_unit_interval_number(value: unknown): value is number {
    return is_finite_number(value) && value >= 0 && value <= 1;
}

function is_valid_bar_count(value: unknown): value is number {
    return is_finite_number(value) && Number.isInteger(value) && value >= MIN_BARS && value <= MAX_BARS;
}

// Per-field fallback: an absent or invalid field simply leaves `next_state`'s
// seeded default in place. Nothing here can fail the overall normalization —
// one bad field must not wipe every other durable setting in the snapshot.
//
// Returns `false` only when the field was *present but rejected* — the one
// case a caller cannot infer from `next_state` alone, because the seeded
// default can coincidentally satisfy a downstream cross-field check (e.g. a
// rejected `loopStart` falls back to `0`, which can still be `<= loopEnd`).
// Callers that gate a cross-field reset on this must capture it into a const
// rather than short-circuit it with `&&`, or a later field in the same
// expression would never get applied.
function apply_durable_field<TValue>(input: ApplyDurableFieldInput<TValue>): boolean {
    const property = get_own_value({ value: input.source, key: input.key });
    if (!property.found) {
        return true;
    }

    if (!input.is_valid(property.value)) {
        return false;
    }

    input.assign_value(property.value);
    return true;
}

function has_valid_loop_configuration(state: TransportState): boolean {
    if (state.loopEnd < state.loopStart) {
        return false;
    }

    if (state.isLooping && state.loopEnd <= state.loopStart) {
        return false;
    }

    return true;
}

function has_valid_punch_configuration(state: TransportState): boolean {
    return state.punchOutBeat > state.punchInBeat;
}

function normalize_transport_object(value: object): TransportState {
    const next_state = create_default_transport_state();

    apply_durable_field({
        source: value,
        key: 'tempo',
        is_valid: is_valid_tempo,
        assign_value: (tempo) => {
            next_state.tempo = tempo;
        },
    });
    apply_durable_field({
        source: value,
        key: 'timeSignatureNumerator',
        is_valid: is_valid_time_signature_numerator,
        assign_value: (numerator) => {
            next_state.timeSignatureNumerator = numerator;
        },
    });
    apply_durable_field({
        source: value,
        key: 'timeSignatureDenominator',
        is_valid: is_valid_time_signature_denominator,
        assign_value: (denominator) => {
            next_state.timeSignatureDenominator = denominator;
        },
    });
    apply_durable_field({
        source: value,
        key: 'isLooping',
        is_valid: is_boolean,
        assign_value: (is_looping) => {
            next_state.isLooping = is_looping;
        },
    });
    const loop_start_ok = apply_durable_field({
        source: value,
        key: 'loopStart',
        is_valid: is_non_negative_finite_number,
        assign_value: (loop_start) => {
            next_state.loopStart = loop_start;
        },
    });
    const loop_end_ok = apply_durable_field({
        source: value,
        key: 'loopEnd',
        is_valid: is_non_negative_finite_number,
        assign_value: (loop_end) => {
            next_state.loopEnd = loop_end;
        },
    });
    apply_durable_field({
        source: value,
        key: 'metronomeEnabled',
        is_valid: is_boolean,
        assign_value: (metronome_enabled) => {
            next_state.metronomeEnabled = metronome_enabled;
        },
    });
    apply_durable_field({
        source: value,
        key: 'metronomeVolume',
        is_valid: is_unit_interval_number,
        assign_value: (metronome_volume) => {
            next_state.metronomeVolume = metronome_volume;
        },
    });
    apply_durable_field({
        source: value,
        key: 'punchInEnabled',
        is_valid: is_boolean,
        assign_value: (punch_in_enabled) => {
            next_state.punchInEnabled = punch_in_enabled;
        },
    });
    const punch_in_beat_ok = apply_durable_field({
        source: value,
        key: 'punchInBeat',
        is_valid: is_non_negative_finite_number,
        assign_value: (punch_in_beat) => {
            next_state.punchInBeat = punch_in_beat;
        },
    });
    const punch_out_beat_ok = apply_durable_field({
        source: value,
        key: 'punchOutBeat',
        is_valid: is_non_negative_finite_number,
        assign_value: (punch_out_beat) => {
            next_state.punchOutBeat = punch_out_beat;
        },
    });
    apply_durable_field({
        source: value,
        key: 'countInEnabled',
        is_valid: is_boolean,
        assign_value: (count_in_enabled) => {
            next_state.countInEnabled = count_in_enabled;
        },
    });
    apply_durable_field({
        source: value,
        key: 'countInBars',
        is_valid: is_valid_bar_count,
        assign_value: (count_in_bars) => {
            next_state.countInBars = count_in_bars;
        },
    });
    apply_durable_field({
        source: value,
        key: 'preRollEnabled',
        is_valid: is_boolean,
        assign_value: (pre_roll_enabled) => {
            next_state.preRollEnabled = pre_roll_enabled;
        },
    });
    apply_durable_field({
        source: value,
        key: 'preRollBars',
        is_valid: is_valid_bar_count,
        assign_value: (pre_roll_bars) => {
            next_state.preRollBars = pre_roll_bars;
        },
    });
    apply_durable_field({
        source: value,
        key: 'masterGain',
        is_valid: is_valid_master_gain,
        assign_value: (master_gain) => {
            next_state.masterGain = master_gain;
        },
    });

    // Cross-field invariants narrow to only the fields they own: an invalid
    // loop pair must not wipe punch/tempo/etc, and vice versa.
    //
    // Post-fallback state alone is not enough: a rejected member of the pair
    // falls back to its default, which can coincidentally satisfy the other
    // member's ordering check and let a region the user never authored
    // survive (e.g. a rejected `loopStart` defaults to `0`, and `0 <=
    // loopEnd` passes for almost any authored `loopEnd`). Gate the reset on
    // the per-field rejection too.
    if (!loop_start_ok || !loop_end_ok || !has_valid_loop_configuration(next_state)) {
        next_state.isLooping = defaultTransportState.isLooping;
        next_state.loopStart = defaultTransportState.loopStart;
        next_state.loopEnd = defaultTransportState.loopEnd;
    }

    if (!punch_in_beat_ok || !punch_out_beat_ok || !has_valid_punch_configuration(next_state)) {
        next_state.punchInEnabled = defaultTransportState.punchInEnabled;
        next_state.punchInBeat = defaultTransportState.punchInBeat;
        next_state.punchOutBeat = defaultTransportState.punchOutBeat;
    }

    return next_state;
}

function has_transport_state_values(input: HasTransportStateValuesInput): boolean {
    return TRANSPORT_STATE_KEYS.every((key) => {
        const property = get_own_value({ value: input.value, key });
        return property.found && property.value === input.state[key];
    });
}

function is_exact_clean_transport_state(value: unknown): value is TransportState {
    if (!is_transport_object(value)) {
        return false;
    }

    if (!has_exact_keys({ value, keys: TRANSPORT_STATE_KEYS })) {
        return false;
    }

    const normalized = normalize_transport_object(value);
    return has_transport_state_values({ value, state: normalized });
}

export function sanitize_transport_snapshot(value: unknown): TransportState {
    if (!is_transport_object(value)) {
        return create_default_transport_state();
    }

    return normalize_transport_object(value);
}

function sanitize_transport_state(value: unknown): TransportState {
    if (is_exact_clean_transport_state(value)) {
        return value;
    }

    return sanitize_transport_snapshot(value);
}

export const transportStore = createStore<TransportState>({
    storage: createAutomergeStorage<TransportState, readonly TempoWriteIntent[]>(DOC_PREFIX_ROOT, 'transport', {
        isLocalRuntimeStateUpdate: ({ currentValue, nextValue }) =>
            !hasPendingTempoClockIntent() &&
            !nextValue.isPlaying &&
            !nextValue.isRecording &&
            (currentValue.isPlaying !== nextValue.isPlaying ||
                currentValue.isRecording !== nextValue.isRecording ||
                currentValue.playheadPosition !== nextValue.playheadPosition) &&
            currentValue.overdubEnabled === nextValue.overdubEnabled &&
            currentValue.scheduleGrainMs === nextValue.scheduleGrainMs &&
            DURABLE_TRANSPORT_KEYS.every((key) => currentValue[key] === nextValue[key]) &&
            (!isAutomergeStorageMutationOwned() || !hasForeignPendingAutomergeStorageWrites(DOC_PREFIX_ROOT)) &&
            !hasOwnedPendingAutomergeStorageWrites(DOC_PREFIX_ROOT),
        fromCrdt: sanitize_transport_state,
        // Audit CC-2 — projection default for a document without this slot, so
        // hydrate never writes the previous project's cache back into truth.
        hydrateMissing: () => defaultTransportState,
        writeMetadata: {
            captureMode: 'operation',
            capture: () => captureTempoWriteMetadata('transport'),
            reduce: ({ current, captured }) => {
                const pending = current ? current.slice() : [];
                pending.push(...captured);
                return pending;
            },
        },
        validateBeforeMutation: ({ metadata, doc }) => {
            if (metadata && !tempoWriteIntentsMatch(doc, metadata, 'transport')) {
                throw new AutomergeStorageWriteConflictError('Tempo edit conflicts with current source or base tempo');
            }
        },
        projectLocalRuntimeUpdatesAcrossOwners: true,
        projectCommittedLocalState: ({ authorityValue, localValue, previousLocalValue }) => ({
            ...authorityValue,
            isPlaying:
                !previousLocalValue || previousLocalValue.isPlaying !== localValue.isPlaying
                    ? localValue.isPlaying
                    : authorityValue.isPlaying,
            isRecording:
                !previousLocalValue || previousLocalValue.isRecording !== localValue.isRecording
                    ? localValue.isRecording
                    : authorityValue.isRecording,
            overdubEnabled:
                !previousLocalValue || previousLocalValue.overdubEnabled !== localValue.overdubEnabled
                    ? localValue.overdubEnabled
                    : authorityValue.overdubEnabled,
            playheadPosition:
                !previousLocalValue || previousLocalValue.playheadPosition !== localValue.playheadPosition
                    ? localValue.playheadPosition
                    : authorityValue.playheadPosition,
            scheduleGrainMs:
                !previousLocalValue || previousLocalValue.scheduleGrainMs !== localValue.scheduleGrainMs
                    ? localValue.scheduleGrainMs
                    : authorityValue.scheduleGrainMs,
        }),
        toCrdt: ({
            tempo,
            timeSignatureNumerator,
            timeSignatureDenominator,
            isLooping,
            loopStart,
            loopEnd,
            metronomeEnabled,
            metronomeVolume,
            punchInEnabled,
            punchInBeat,
            punchOutBeat,
            countInEnabled,
            countInBars,
            preRollEnabled,
            preRollBars,
            masterGain,
        }) => ({
            tempo,
            timeSignatureNumerator,
            timeSignatureDenominator,
            isLooping,
            loopStart,
            loopEnd,
            metronomeEnabled,
            metronomeVolume,
            punchInEnabled,
            punchInBeat,
            punchOutBeat,
            countInEnabled,
            countInBars,
            preRollEnabled,
            preRollBars,
            masterGain,
        }),
    }),
    initialData: defaultTransportState,
    sanitize: sanitize_transport_state,
});
