import { resolveHumanizerPreset } from './HumanizerParameters';
import { PROCESSOR_PARAM_DEFAULTS, type ProcessorType } from './ProcessorCatalog';

type CommonControl = { id: string; label: string; defaultValue: number };
type ChoiceControl = CommonControl & { kind: 'choice'; options: readonly { value: number; label: string }[] };
type KnobControl = CommonControl & {
    kind: 'knob';
    min: number;
    max: number;
    step: number;
    unit?: string;
    format?: 'midiNote';
    numericDomain?: 'integer';
};
export type ProcessorScalarControl = ChoiceControl | KnobControl;

function panelDefault(type: ProcessorType, id: string): number {
    const value = PROCESSOR_PARAM_DEFAULTS[type][id];
    if (value === undefined) {
        throw new Error(`Missing panel default for ${type}.${id}`);
    }
    return value;
}

function choice(type: ProcessorType, id: string, label: string, options: readonly string[]): ChoiceControl {
    return {
        kind: 'choice',
        id,
        label,
        options: options.map((option, value) => ({ value, label: option })),
        defaultValue: panelDefault(type, id),
    };
}

type KnobOptions = Pick<KnobControl, 'min' | 'max' | 'step' | 'unit' | 'format' | 'numericDomain'>;

function knob(type: ProcessorType, id: string, label: string, options: KnobOptions): KnobControl {
    return {
        kind: 'knob',
        id,
        label,
        min: options.min,
        max: options.max,
        step: options.step,
        unit: options.unit,
        format: options.format,
        numericDomain: options.numericDomain,
        defaultValue: panelDefault(type, id),
    };
}

export const PROCESSOR_SCALAR_CONTROLS: Record<ProcessorType, readonly ProcessorScalarControl[]> = {
    arpeggiator: [
        choice('arpeggiator', 'mode', 'Mode', [
            'Up',
            'Down',
            'Up-Down',
            'Down-Up',
            'Random',
            'Order',
            'Chord',
            'Pattern',
        ]),
        knob('arpeggiator', 'rate_denom', 'Rate', { min: 1, max: 32, step: 1 }),
        knob('arpeggiator', 'gate', 'Gate', { min: 0.01, max: 2, step: 0.01 }),
        knob('arpeggiator', 'swing', 'Swing', { min: 0, max: 1, step: 0.01 }),
        knob('arpeggiator', 'octave_range', 'Octaves', { min: 1, max: 4, step: 1, numericDomain: 'integer' }),
        choice('arpeggiator', 'octave_direction', 'Oct Dir', ['Up', 'Down', 'Up-Down']),
        choice('arpeggiator', 'velocity_mode', 'Vel Mode', ['Input', 'Fixed', 'Random']),
        knob('arpeggiator', 'fixed_velocity', 'Fixed Vel', { min: 1, max: 127, step: 1, numericDomain: 'integer' }),
        choice('arpeggiator', 'restart_mode', 'Restart', ['Free', 'On Note', 'On Bar']),
    ],
    chord: [
        choice('chord', 'chord_type', 'Chord', [
            'Major',
            'Minor',
            'Dim',
            'Aug',
            'Sus2',
            'Sus4',
            'Dom7',
            'Maj7',
            'Min7',
            'Dim7',
            '9th',
            '11th',
        ]),
        choice('chord', 'voicing', 'Voicing', ['Close', 'Drop 2', 'Drop 3', 'Spread']),
        knob('chord', 'strum_ms', 'Strum', { min: 0, max: 100, step: 1, unit: 'ms' }),
        choice('chord', 'strum_direction', 'Strum Dir', ['Up', 'Down']),
    ],
    chordMemory: [choice('chordMemory', 'transpose_mode', 'Transpose', ['Off', 'On'])],
    scale: [
        choice('scale', 'root', 'Root', ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']),
        choice('scale', 'scale', 'Scale', [
            'Major',
            'Minor',
            'Harm Min',
            'Mel Min',
            'Dorian',
            'Phrygian',
            'Lydian',
            'Mixolyd.',
            'Pent Maj',
            'Pent Min',
            'Blues',
            'Whole',
            'Dimin.',
            'Chromatic',
        ]),
        choice('scale', 'remap_mode', 'Remap', ['Nearest', 'Up', 'Down']),
        knob('scale', 'transpose', 'Transpose', { min: -7, max: 7, step: 1, unit: 'deg', numericDomain: 'integer' }),
    ],
    harmonizer: [
        choice('harmonizer', 'root', 'Root', ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']),
        choice('harmonizer', 'scale', 'Scale', ['Major', 'Minor', 'Dorian', 'Mixolyd.', 'Pent.', 'Chromatic']),
        knob('harmonizer', 'voice0_degrees', 'Voice 1', {
            min: -7,
            max: 7,
            step: 1,
            unit: 'deg',
            numericDomain: 'integer',
        }),
        choice('harmonizer', 'voice0_enabled', 'V1', ['Off', 'On']),
        knob('harmonizer', 'voice1_degrees', 'Voice 2', {
            min: -7,
            max: 7,
            step: 1,
            unit: 'deg',
            numericDomain: 'integer',
        }),
        choice('harmonizer', 'voice1_enabled', 'V2', ['Off', 'On']),
    ],
    repeater: [
        knob('repeater', 'repeat_count', 'Repeats', { min: 1, max: 16, step: 1, numericDomain: 'integer' }),
        knob('repeater', 'rate_denom', 'Rate', { min: 1, max: 32, step: 1 }),
        knob('repeater', 'decay', 'Decay', { min: 0, max: 1, step: 0.01 }),
        knob('repeater', 'gate', 'Gate', { min: 0.01, max: 2, step: 0.01 }),
        knob('repeater', 'pitch_step', 'Pitch', { min: -12, max: 12, step: 1, unit: 'st', numericDomain: 'integer' }),
    ],
    velocity: [
        choice('velocity', 'mode', 'Mode', ['Pass', 'Fixed', 'Compress', 'Expand', 'Curve', 'Random']),
        knob('velocity', 'fixed_vel', 'Fixed', { min: 1, max: 127, step: 1, numericDomain: 'integer' }),
        knob('velocity', 'compress_amount', 'Amount', { min: 0, max: 3, step: 0.01 }),
        choice('velocity', 'curve', 'Curve', ['Linear', 'Soft', 'Hard', 'S-Curve']),
    ],
    humanizer: [
        choice('humanizer', 'preset', 'Feel', ['Tight', 'Loose', 'Drunk', 'Rushed', 'Laid Back']),
        knob('humanizer', 'timing_sigma_ms', 'Time Jitter', { min: 0, max: 30, step: 0.5, unit: 'ms' }),
        knob('humanizer', 'vel_sigma', 'Vel Jitter', { min: 0, max: 30, step: 1 }),
        knob('humanizer', 'timing_mean_ms', 'Offset', { min: -30, max: 30, step: 0.5, unit: 'ms' }),
    ],
    filter: [
        knob('filter', 'note_min', 'Low', { min: 0, max: 127, step: 1, format: 'midiNote', numericDomain: 'integer' }),
        knob('filter', 'note_max', 'High', { min: 0, max: 127, step: 1, format: 'midiNote', numericDomain: 'integer' }),
        knob('filter', 'vel_min', 'Vel Min', { min: 0, max: 127, step: 1, numericDomain: 'integer' }),
        knob('filter', 'vel_max', 'Vel Max', { min: 0, max: 127, step: 1, numericDomain: 'integer' }),
        choice('filter', 'invert', 'Invert', ['Off', 'On']),
    ],
    transposer: [
        knob('transposer', 'semitones', 'Semi', { min: -12, max: 12, step: 1, unit: 'st', numericDomain: 'integer' }),
        knob('transposer', 'octaves', 'Oct', { min: -3, max: 3, step: 1, unit: 'oct', numericDomain: 'integer' }),
        knob('transposer', 'random_range', 'Random', {
            min: 0,
            max: 12,
            step: 1,
            unit: 'st',
            numericDomain: 'integer',
        }),
    ],
    groove: [],
    ccGenerator: [
        knob('ccGenerator', 'cc_number', 'CC #', { min: 0, max: 127, step: 1, numericDomain: 'integer' }),
        choice('ccGenerator', 'shape', 'Shape', ['Sine', 'Tri', 'Square', 'Saw↑', 'Saw↓', 'S&H']),
        knob('ccGenerator', 'rate_denom', 'Rate', { min: 1, max: 32, step: 1 }),
        knob('ccGenerator', 'min', 'Min', { min: 0, max: 127, step: 1, numericDomain: 'integer' }),
        knob('ccGenerator', 'max', 'Max', { min: 0, max: 127, step: 1, numericDomain: 'integer' }),
        choice('ccGenerator', 'retrigger', 'Retrig', ['Off', 'On']),
    ],
    euclidean: [
        knob('euclidean', 'hits', 'Hits', { min: 0, max: 32, step: 1, numericDomain: 'integer' }),
        knob('euclidean', 'steps', 'Steps', { min: 1, max: 32, step: 1, numericDomain: 'integer' }),
        knob('euclidean', 'rotation', 'Rotate', { min: 0, max: 31, step: 1, numericDomain: 'integer' }),
        knob('euclidean', 'rate_denom', 'Rate', { min: 1, max: 32, step: 1 }),
        knob('euclidean', 'gate', 'Gate', { min: 0.01, max: 2, step: 0.01 }),
        knob('euclidean', 'note', 'Note', { min: 0, max: 127, step: 1, format: 'midiNote', numericDomain: 'integer' }),
        knob('euclidean', 'velocity', 'Vel', { min: 1, max: 127, step: 1, numericDomain: 'integer' }),
    ],
    markov: [
        knob('markov', 'rate_denom', 'Rate', { min: 1, max: 32, step: 1 }),
        knob('markov', 'gate', 'Gate', { min: 0.01, max: 2, step: 0.01 }),
        knob('markov', 'velocity', 'Vel', { min: 1, max: 127, step: 1, numericDomain: 'integer' }),
    ],
    mutation: [
        knob('mutation', 'depth', 'Depth', { min: 0, max: 1, step: 0.01 }),
        knob('mutation', 'rate', 'Rate', { min: 0.1, max: 10, step: 0.1 }),
    ],
};

/** Whether a value is legal for one plain scalar control exposed by its owner. */
export function isProcessorScalarValue(type: string, id: string, value: number): boolean {
    if (!Number.isFinite(value)) {
        return false;
    }
    const entry = Object.entries(PROCESSOR_SCALAR_CONTROLS).find(([name]) => name === type);
    const control = entry?.[1].find((candidate) => candidate.id === id);
    if (!control) {
        return false;
    }
    if (control.kind === 'choice') {
        return control.options.some((option) => option.value === value);
    }
    if (control.numericDomain === 'integer' && !Number.isInteger(value)) {
        return false;
    }
    return value >= control.min && value <= control.max;
}

/** Whether the saved insertion order lets a Humanizer write reach its worker value. */
export function isProcessorScalarWriteEffective(
    type: string,
    id: string,
    params: Readonly<Record<string, number>> = {}
): boolean {
    if (type !== 'humanizer') {
        return true;
    }
    const controls = ['timing_sigma_ms', 'timing_mean_ms', 'vel_sigma'];
    const keys = Object.keys(params);
    const presetIndex = keys.indexOf('preset');
    if (id === 'preset') {
        if (presetIndex < 0) {
            return true;
        }
        return !keys.slice(presetIndex + 1).some((key) => controls.includes(key));
    }
    if (!controls.includes(id) || presetIndex < 0) {
        return true;
    }
    const preset = params.preset;
    if (preset === undefined || !resolveHumanizerPreset(preset)) {
        return true;
    }
    const controlIndex = keys.indexOf(id);
    return controlIndex < 0 || controlIndex > presetIndex;
}
