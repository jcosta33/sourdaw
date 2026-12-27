/**
 * Grinder drum machine domain models.
 * Plain types describing kit state — no behavior, no framework dependencies.
 */

/** Calibrate the six voices by rendered level so the crash and ride keep their levels. */
const AUTHORED_DEFAULT_ACCENT_PAD_VOLUMES = [0.475, 0.641, 0.514, 0.514, 0.589, 0.641] as const;

export type DrumEngineType =
    // Circuit-faithful 808
    | 'kick-808'
    | 'fm-kick'
    | 'snare-808'
    | 'hihat-closed'
    | 'hihat-open'
    | 'clap'
    | 'cowbell'
    | 'clave'
    | 'rimshot'
    | 'maracas'
    | 'tom-808-low'
    | 'tom-808-mid'
    | 'tom-808-high'
    | 'conga-808-low'
    | 'conga-808-high'
    // Circuit-faithful 909
    | 'kick-909'
    | 'clap-909'
    | 'hihat-909'
    // CR-78
    | 'cr78-drum'
    | 'cr78-metallic'
    // Generic / analog voices
    | 'kick-analog'
    | 'snare-analog'
    | 'hihat-fm-closed'
    | 'hihat-fm-open'
    | 'tom'
    | 'cymbal'
    | 'shaker'
    | 'perc-generic'
    // Acoustic snare articulations
    | 'brush'
    | 'cross-stick'
    // Melodic / textural
    | 'modal-tabla'
    | 'modal-bongo'
    | 'modal-woodblock'
    | 'modal-metal'
    | 'fm-perc'
    | 'sample';

export type PadState = {
    id: number;
    name: string;
    color: string;
    engineType: DrumEngineType;
    chokeGroup: number; // 0 = none, 1-16
    midiNote: number; // default: 36 + pad index (GM drum map)
    volume: number; // 0-1
    pan: number; // -1 to 1
    muted: boolean;
    soloed: boolean;

    // Engine params (subset exposed to UI — full set sent via set_pad_param)
    tune: number; // -24 to +24 semitones
    decay: number; // 0-1 (mapped to engine-specific range)
    tone: number; // 0-1 (brightness / color)
    drive: number; // 0-10
    filterCutoff: number; // 20-20000 Hz
    filterResonance: number; // 0.5-20
    sendReverb: number; // 0-1
    sendDelay: number; // 0-1

    // Engine voicing overrides and persisted compatibility choices.
    engineParams: Record<string, number>;
};

export type StepCondition = 'always' | 'fill' | 'not-fill' | 'first' | 'not-first';

export type Step = {
    active: boolean;
    velocity: number; // 0-1
    probability: number; // 0-1
    microTiming: number; // -0.5 to +0.5 steps
    retriggerCount: number; // 0 = none, 1-16
    condition: StepCondition;
    paramLocks: Record<string, number>;
    soundLock?: DrumEngineType; // Elektron-style per-step engine override
};

export type Pattern = {
    id: string;
    name: string;
    stepsPerBar: number; // 16, 32
    bars: number; // 1-4
    tracks: Array<{
        padIndex: number;
        steps: Step[];
        stepsOverride?: number; // polymetric: per-track step count
    }>;
};

export type MorphState = {
    enabled: boolean;
    targetPatternId: string | null;
    position: number;
};

export const DEFAULT_MORPH_STATE: MorphState = { enabled: false, targetPatternId: null, position: 0 };

export const BALANCED_TOASTER_VOICES = 'balanced';

export type ToasterKit = {
    version: number;
    /** Legacy source levels apply when this choice is absent. */
    voiceCalibration?: typeof BALANCED_TOASTER_VOICES;
    name: string;
    // Saved kits without this opt-in play all modal engine names as Tabla.
    modalVoicing?: 'named';
    pads: PadState[];
    patterns: Pattern[];
    activePatternId: string;
    // Optional for older presets; project hydration supplies the default.
    morph?: MorphState;
    /** Old kits omit this flag and keep the circuit voices’ original drive behavior. */
    circuitCrunch?: boolean;
    /** Old kits omit this flag and keep the original circuit and FM voicing. */
    percussionShaping?: true;
    swing: number; // 0-1
    masterGain: number; // 0-2
    reverbMix: number; // 0-1
    reverbDecay: number; // 0-0.99
    delayTime: number; // 10-2000 ms
    delayFeedback: number; // 0-0.95
    delayMix: number; // 0-1
    // Lo-fi vintage processing
    lofiBits: number; // 4-16 (16 = off)
    lofiRate: number; // 4000-44100 Hz (44100 = off)
    lofiMix: number; // 0-1

    macros: [number, number, number, number, number, number, number, number];
};

export const PAD_COLORS = [
    '#E06060',
    '#E08860',
    '#E0B060',
    '#B0E060',
    '#60E080',
    '#60C8E0',
    '#6088E0',
    '#8860E0',
    '#E060B0',
    '#E06080',
    '#C0C060',
    '#60E0C0',
    '#A080E0',
    '#E0A080',
    '#80C0E0',
    '#C080E0',
];

export const DEFAULT_PAD_NAMES = [
    'Kick',
    'Snare',
    'Closed HH',
    'Open HH',
    'Clap',
    'Rim',
    'Low Tom',
    'Mid Tom',
    'Hi Tom',
    'Crash',
    'Ride',
    'Cowbell',
    'Clave',
    'Shaker',
    'Perc 1',
    'Perc 2',
];

export const DEFAULT_ENGINE_TYPES: DrumEngineType[] = [
    'kick-808',
    'snare-808',
    'hihat-closed',
    'hihat-open',
    'clap',
    'rimshot',
    'tom-808-low',
    'tom-808-mid',
    'tom-808-high',
    'cymbal',
    'cymbal',
    'cowbell',
    'clave',
    'shaker',
    'perc-generic',
    'perc-generic',
];

export function createDefaultPad(index: number): PadState {
    return {
        id: index,
        name: DEFAULT_PAD_NAMES[index] ?? `Pad ${index + 1}`,
        color: PAD_COLORS[index] ?? '#888',
        engineType: DEFAULT_ENGINE_TYPES[index] ?? 'perc-generic',
        chokeGroup: index === 2 || index === 3 ? 1 : 0, // hats share choke group
        midiNote: 36 + index,
        volume: 0.8,
        pan: 0,
        muted: false,
        soloed: false,
        tune: 0,
        decay: 0.5,
        tone: 0.5,
        drive: 0,
        filterCutoff: 20000,
        filterResonance: 1,
        sendReverb: 0.1,
        sendDelay: 0,
        engineParams: {},
    };
}

const CYMBAL_ARTICULATION = { ride: 1, crash: 2 };

export function withCymbalArticulation(pad: PadState, articulation: keyof typeof CYMBAL_ARTICULATION): PadState {
    return {
        ...pad,
        engineParams: { ...pad.engineParams, cymbal_articulation: CYMBAL_ARTICULATION[articulation] },
    };
}

export const HAND_PERCUSSION_ARTICULATION_PARAM = 'hand_percussion_articulation';
const HAND_PERCUSSION_ARTICULATION = { guiro: 1, shekere: 2, cabasa: 3, shaker: 4 };

export function isHandPercussionArticulation(value: number): boolean {
    return Object.values(HAND_PERCUSSION_ARTICULATION).includes(value);
}

export function withHandPercussionArticulation(
    pad: PadState,
    articulation: keyof typeof HAND_PERCUSSION_ARTICULATION
): PadState {
    return {
        ...pad,
        engineParams: {
            ...pad.engineParams,
            [HAND_PERCUSSION_ARTICULATION_PARAM]: HAND_PERCUSSION_ARTICULATION[articulation],
        },
    };
}

export function createFactoryShakerPad(index: number, volume = 0.8): PadState {
    return withHandPercussionArticulation(
        { ...createDefaultPad(index), name: 'Shaker', engineType: 'shaker', volume },
        'shaker'
    );
}

/** Opt pads in on a newly authored default layout. */
export function withDefaultPadArticulation(pad: PadState): PadState {
    if (pad.id === 9) {
        return withCymbalArticulation(pad, 'crash');
    }
    if (pad.id === 10) {
        return withCymbalArticulation(pad, 'ride');
    }
    if (pad.id === 13) {
        return withHandPercussionArticulation(pad, 'shaker');
    }
    return pad;
}

export function withAuthoredDefaultPadVoicing(pad: PadState): PadState {
    const volume = AUTHORED_DEFAULT_ACCENT_PAD_VOLUMES[pad.id];
    if (volume !== undefined) {
        return { ...pad, volume };
    }
    return withDefaultPadArticulation(pad);
}

function createDefaultStep(): Step {
    return {
        active: false,
        velocity: 0.8,
        probability: 1,
        microTiming: 0,
        retriggerCount: 0,
        condition: 'always',
        paramLocks: {},
    };
}

export function createDefaultPattern(numPads: number): Pattern {
    return {
        id: 'A1',
        name: 'Pattern A1',
        stepsPerBar: 16,
        bars: 1,
        tracks: Array.from({ length: numPads }, (_, index) => ({
            padIndex: index,
            steps: Array.from({ length: 16 }, () => createDefaultStep()),
        })),
    };
}

/**
 * Return a kit with `activePatternId` switched to `patternId`, or the same kit
 * unchanged when `patternId` does not name a pattern that exists. The model
 * carries multiple patterns, and the selected pattern is the editable A source.
 * The guard keeps a stray id from pointing playback or export at a missing
 * pattern. Selecting B for editing disables morph until A is selected again.
 */
export function withActivePatternId(kit: ToasterKit, patternId: string): ToasterKit {
    if (kit.activePatternId === patternId) {
        return kit;
    }
    if (!kit.patterns.some((pattern) => pattern.id === patternId)) {
        return kit;
    }
    const morph = getValidMorphState(kit);
    return {
        ...kit,
        activePatternId: patternId,
        morph: patternId === morph.targetPatternId ? { ...morph, enabled: false } : morph,
    };
}

export function getValidMorphState(kit: ToasterKit): MorphState {
    const morph = kit.morph;
    const targetPatternId =
        typeof morph?.targetPatternId === 'string' &&
        kit.patterns.some((pattern) => pattern.id === morph.targetPatternId)
            ? morph.targetPatternId
            : null;
    let position = 0;
    if (typeof morph?.position === 'number' && Number.isFinite(morph.position)) {
        position = Math.max(0, Math.min(1, morph.position));
    }
    return {
        enabled: morph?.enabled === true && targetPatternId !== null && targetPatternId !== kit.activePatternId,
        targetPatternId,
        position,
    };
}

/**
 * Pads on the Toaster's playing surface. 16-levels mode, the pad grid, the
 * pad mixer, and the default kit all address exactly this many pads — a
 * surface that sized itself differently from the mode that spreads one pad
 * across it would leave pads unreachable or steps with no pad.
 */
export const TOASTER_PAD_COUNT = 16;

export const RESONATOR_TUNING_PARAM = 'resonator_tuning';
export const CALIBRATED_TOM_ENGINE_PARAM = 'calibrated_tom_engine';

/** Mark authored pads, including those that may later select an 808 engine. */
export function with808ResonatorTuning(kit: ToasterKit): ToasterKit {
    return {
        ...kit,
        pads: kit.pads.map((pad) => ({
            ...pad,
            engineParams: { ...pad.engineParams, [RESONATOR_TUNING_PARAM]: 1 },
        })),
    };
}

export function createDefaultKit(): ToasterKit {
    const numPads = TOASTER_PAD_COUNT;
    return {
        version: 1,
        name: 'Plain Bread',
        pads: Array.from({ length: numPads }, (_, index) => createDefaultPad(index)),
        patterns: [createDefaultPattern(numPads)],
        activePatternId: 'A1',
        morph: structuredClone(DEFAULT_MORPH_STATE),
        swing: 0,
        masterGain: 1,
        reverbMix: 0.15,
        reverbDecay: 0.5,
        delayTime: 375,
        delayFeedback: 0.35,
        delayMix: 0,
        lofiBits: 16,
        lofiRate: 44100,
        lofiMix: 0,
        macros: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
    };
}
