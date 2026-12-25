export type BuiltinSynthWaveform = 'sine' | 'triangle' | 'sawtooth' | 'square';

export type BuiltinSynthFilterType = 'lowpass' | 'highpass' | 'bandpass';

export type BuiltinSynthParams = {
    waveform: BuiltinSynthWaveform;
    attack: number;
    decay: number;
    sustain: number;
    release: number;
    filterCutoff: number;
    filterResonance: number;
    filterType: BuiltinSynthFilterType;
    filterEnvAmount: number;
    detune: number;
    gain: number;
    osc2Waveform: BuiltinSynthWaveform;
    osc2Detune: number;
    osc2Mix: number;
    subOscLevel: number;
    noiseLevel: number;
    vibratoRate: number;
    vibratoDepth: number;
    vibratoDelay: number;
    stereoSpread: number;
    filterVelocitySensitivity: number;
};

export type BuiltinSynthMpeParams = {
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    /**
     * Semitone range `pitchBend` is expressed in, resolved by the caller
     * (audit MD-8). Required whenever `pitchBend` is set: the raw wire delta
     * carries no depth, and this module deliberately holds no default of its
     * own — a second copy of the MPE ±48 constant here is exactly how the live
     * and playback paths drifted apart.
     */
    pitchBendRangeSemitones?: number;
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

/**
 * Writes every point before the slice's `untilTime`; true once the voice has no
 * more to write. The first call must reach past the note's start before the
 * note sounds.
 */
export type BuiltinSynthAdvance = (slice: BuiltinSynthAutomationSlice) => boolean;

/** The parameters automation drives, fixed for the whole note. */
export type BuiltinSynthVoiceAutomation = {
    followedParams: ReadonlySet<string>;
};
