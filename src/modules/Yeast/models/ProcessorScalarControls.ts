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

function knob(
    type: ProcessorType,
    id: string,
    label: string,
    min: number,
    max: number,
    step: number,
    unit?: string,
    format?: 'midiNote'
): KnobControl {
    return { kind: 'knob', id, label, min, max, step, unit, format, defaultValue: panelDefault(type, id) };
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
        knob('arpeggiator', 'rate_denom', 'Rate', 1, 32, 1),
        knob('arpeggiator', 'gate', 'Gate', 0.01, 2, 0.01),
        knob('arpeggiator', 'swing', 'Swing', 0, 1, 0.01),
        knob('arpeggiator', 'octave_range', 'Octaves', 1, 4, 1),
        choice('arpeggiator', 'octave_direction', 'Oct Dir', ['Up', 'Down', 'Up-Down']),
        choice('arpeggiator', 'velocity_mode', 'Vel Mode', ['Input', 'Fixed', 'Random']),
        knob('arpeggiator', 'fixed_velocity', 'Fixed Vel', 1, 127, 1),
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
        knob('chord', 'strum_ms', 'Strum', 0, 100, 1, 'ms'),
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
        knob('scale', 'transpose', 'Transpose', -7, 7, 1, 'deg'),
    ],
    harmonizer: [
        choice('harmonizer', 'root', 'Root', ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']),
        choice('harmonizer', 'scale', 'Scale', ['Major', 'Minor', 'Dorian', 'Mixolyd.', 'Pent.', 'Chromatic']),
        knob('harmonizer', 'voice0_degrees', 'Voice 1', -7, 7, 1, 'deg'),
        choice('harmonizer', 'voice0_enabled', 'V1', ['Off', 'On']),
        knob('harmonizer', 'voice1_degrees', 'Voice 2', -7, 7, 1, 'deg'),
        choice('harmonizer', 'voice1_enabled', 'V2', ['Off', 'On']),
    ],
    repeater: [
        knob('repeater', 'repeat_count', 'Repeats', 1, 16, 1),
        knob('repeater', 'rate_denom', 'Rate', 1, 32, 1),
        knob('repeater', 'decay', 'Decay', 0, 1, 0.01),
        knob('repeater', 'gate', 'Gate', 0.01, 2, 0.01),
        knob('repeater', 'pitch_step', 'Pitch', -12, 12, 1, 'st'),
    ],
    velocity: [
        choice('velocity', 'mode', 'Mode', ['Pass', 'Fixed', 'Compress', 'Expand', 'Curve', 'Random']),
        knob('velocity', 'fixed_vel', 'Fixed', 1, 127, 1),
        knob('velocity', 'compress_amount', 'Amount', 0, 3, 0.01),
        choice('velocity', 'curve', 'Curve', ['Linear', 'Soft', 'Hard', 'S-Curve']),
    ],
    humanizer: [
        choice('humanizer', 'preset', 'Feel', ['Tight', 'Loose', 'Drunk', 'Rushed', 'Laid Back']),
        knob('humanizer', 'timing_sigma_ms', 'Time Jitter', 0, 30, 0.5, 'ms'),
        knob('humanizer', 'vel_sigma', 'Vel Jitter', 0, 30, 1),
        knob('humanizer', 'timing_mean_ms', 'Offset', -30, 30, 0.5, 'ms'),
    ],
    filter: [
        knob('filter', 'note_min', 'Low', 0, 127, 1, undefined, 'midiNote'),
        knob('filter', 'note_max', 'High', 0, 127, 1, undefined, 'midiNote'),
        knob('filter', 'vel_min', 'Vel Min', 0, 127, 1),
        knob('filter', 'vel_max', 'Vel Max', 0, 127, 1),
        choice('filter', 'invert', 'Invert', ['Off', 'On']),
    ],
    transposer: [
        knob('transposer', 'semitones', 'Semi', -12, 12, 1, 'st'),
        knob('transposer', 'octaves', 'Oct', -3, 3, 1, 'oct'),
        knob('transposer', 'random_range', 'Random', 0, 12, 1, 'st'),
    ],
    groove: [],
    ccGenerator: [
        knob('ccGenerator', 'cc_number', 'CC #', 0, 127, 1),
        choice('ccGenerator', 'shape', 'Shape', ['Sine', 'Tri', 'Square', 'Saw↑', 'Saw↓', 'S&H']),
        knob('ccGenerator', 'rate_denom', 'Rate', 1, 32, 1),
        knob('ccGenerator', 'min', 'Min', 0, 127, 1),
        knob('ccGenerator', 'max', 'Max', 0, 127, 1),
        choice('ccGenerator', 'retrigger', 'Retrig', ['Off', 'On']),
    ],
    euclidean: [
        knob('euclidean', 'hits', 'Hits', 0, 32, 1),
        knob('euclidean', 'steps', 'Steps', 1, 32, 1),
        knob('euclidean', 'rotation', 'Rotate', 0, 31, 1),
        knob('euclidean', 'rate_denom', 'Rate', 1, 32, 1),
        knob('euclidean', 'gate', 'Gate', 0.01, 2, 0.01),
        knob('euclidean', 'note', 'Note', 0, 127, 1, undefined, 'midiNote'),
        knob('euclidean', 'velocity', 'Vel', 1, 127, 1),
    ],
    markov: [
        knob('markov', 'rate_denom', 'Rate', 1, 32, 1),
        knob('markov', 'gate', 'Gate', 0.01, 2, 0.01),
        knob('markov', 'velocity', 'Vel', 1, 127, 1),
    ],
    mutation: [knob('mutation', 'depth', 'Depth', 0, 1, 0.01), knob('mutation', 'rate', 'Rate', 0.1, 10, 0.1)],
};

/** Controls whose worker codecs round values before applying them. */
const INTEGER_SCALAR_CONTROLS: Partial<Record<ProcessorType, readonly string[]>> = {
    arpeggiator: ['octave_range', 'fixed_velocity'],
    scale: ['transpose'],
    harmonizer: ['voice0_degrees', 'voice1_degrees'],
    repeater: ['repeat_count', 'pitch_step'],
    velocity: ['fixed_vel'],
    filter: ['note_min', 'note_max', 'vel_min', 'vel_max'],
    transposer: ['semitones', 'octaves', 'random_range'],
    ccGenerator: ['cc_number', 'min', 'max'],
    euclidean: ['hits', 'steps', 'rotation', 'note', 'velocity'],
    markov: ['velocity'],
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
    const integerControls = Object.entries(INTEGER_SCALAR_CONTROLS).find(([name]) => name === type)?.[1] ?? [];
    if (integerControls.includes(id) && !Number.isInteger(value)) {
        return false;
    }
    return value >= control.min && value <= control.max;
}
