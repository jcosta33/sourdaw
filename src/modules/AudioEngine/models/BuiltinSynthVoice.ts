/**
 * The built-in synth and drum synth voices note scheduling sounds a note
 * through. The Synth device owns the voices; AudioEngine declares the shapes
 * it schedules them with, structurally equal to Synth's own, so the engine and
 * the core modules that schedule notes never import the device.
 */

import { type DrumKit, type SynthParams } from './SynthModels';

/** Per-note MPE expression a built-in synth voice sounds. */
export type BuiltinSynthMpe = {
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    /** Semitone range `pitchBend` is expressed in, resolved by the caller. */
    pitchBendRangeSemitones?: number;
};

/** Offline-only deterministic sum a shared voice builder connects its summing inputs through. */
export type BuiltinSynthOfflineConnectSum = (source: AudioNode, destination: AudioNode) => void;

export type BuiltinDrumVoiceType =
    | 'kick'
    | 'snare'
    | 'clap'
    | 'closed-hh'
    | 'open-hh'
    | 'tom-low'
    | 'tom-mid'
    | 'tom-high'
    | 'cowbell'
    | 'rimshot'
    | 'conga-low'
    | 'conga-mid'
    | 'conga-high'
    | 'maracas'
    | 'clave';

/** A synthesized drum kit: each MIDI note sounds one analog drum voice. */
export type BuiltinDrumKitDef = {
    id: string;
    name: string;
    voices: { name: string; midiNote: number; type: BuiltinDrumVoiceType }[];
};

/** The synth parameters a voice can take from automation. */
export type BuiltinSynthAutomatableParam =
    | 'attack'
    | 'decay'
    | 'sustain'
    | 'release'
    | 'filterCutoff'
    | 'filterResonance'
    | 'filterEnvAmount'
    | 'detune'
    | 'gain'
    | 'osc2Detune'
    | 'osc2Mix'
    | 'subOscLevel'
    | 'noiseLevel'
    | 'vibratoRate'
    | 'vibratoDepth'
    | 'stereoSpread';

/** The stretch of automation one `advance` call writes, on the audio clock. */
export type BuiltinSynthAutomationSlice = {
    valueAt: (param: BuiltinSynthAutomatableParam, time: number) => number;
    untilTime: number;
};

export type BuiltinSynthAutomatedNoteInput = {
    ctx: BaseAudioContext;
    destination: AudioNode;
    pitch: number;
    startTime: number;
    duration: number;
    velocity: number;
    params: SynthParams;
    mpe?: BuiltinSynthMpe;
    clipGain?: number;
    connectSum?: BuiltinSynthOfflineConnectSum;
    /** The parameters automation drives, fixed for the whole note. */
    followedParams: ReadonlySet<string>;
};

export type BuiltinSynthAutomatedNote = {
    source: OscillatorNode & { _env: GainNode };
    /**
     * Writes every point before the slice's `untilTime`; true once the voice has
     * no more to write. The first call must reach past the note's start before
     * the note sounds. Never call it on a voice the caller has stopped.
     */
    advance: (slice: BuiltinSynthAutomationSlice) => boolean;
    retireAutomation: (audioTime: number) => boolean;
};

export type BuiltinSynthVoice = {
    /** Schedule one built-in synth note that follows automation of its device parameters. */
    scheduleAutomatedNote: {
        (
            input: BuiltinSynthAutomatedNoteInput & { monitoredPitchBend: { initialCents: number } }
        ): BuiltinSynthAutomatedNote & {
            setPitchBend: (cents: number, audioTime: number) => void;
        };
        (input: BuiltinSynthAutomatedNoteInput): BuiltinSynthAutomatedNote;
    };
    /** Schedule one live built-in synth note; the returned oscillator carries its amplitude envelope. */
    scheduleNote: (
        ctx: BaseAudioContext,
        destination: AudioNode,
        pitch: number,
        startTime: number,
        duration: number,
        velocity: number,
        params: SynthParams,
        mpe?: BuiltinSynthMpe,
        clipGain?: number
    ) => OscillatorNode & { _env: GainNode };
    /** Schedule one built-in synth note into an offline render. */
    scheduleNoteOffline: (
        ctx: BaseAudioContext,
        destination: AudioNode,
        pitch: number,
        startTime: number,
        duration: number,
        velocity: number,
        params: SynthParams,
        mpe?: BuiltinSynthMpe,
        clipGain?: number,
        connectSum?: BuiltinSynthOfflineConnectSum
    ) => void;
    /** Schedule one hit of a factory kit as a built-in synth voice; `null` when no voice covers the pitch. */
    scheduleKitNote: (
        ctx: BaseAudioContext,
        destination: AudioNode,
        kit: DrumKit,
        pitch: number,
        startTime: number,
        duration: number,
        velocity: number,
        clipGain: number,
        kitGain: number,
        connectSum?: BuiltinSynthOfflineConnectSum
    ) => OscillatorNode | null;
    /** Schedule one hit of a synthesized drum kit; false when no voice covers the pitch or the hit has no level. */
    scheduleDrumKitNote: (
        ctx: BaseAudioContext,
        destination: AudioNode,
        kit: BuiltinDrumKitDef,
        midiNote: number,
        startTime: number,
        velocity: number,
        clipGain: number,
        kitGain: number,
        connectSum?: BuiltinSynthOfflineConnectSum
    ) => boolean;
    /** The synthesized drum kit a drum device's kit index selects, or `null`. */
    getDrumKitDefByIndex: (index: number) => BuiltinDrumKitDef | null;
    /** The built-in synth parameters a device chain plays, defaults when it holds no built-in synth. */
    getSynthParamsFromDevices: (devices: { type: string; parameterValues: Record<string, number> }[]) => SynthParams;
};
