/** Parameter metadata for UI rendering */
export type FermenterParamDef = {
    id: string;
    label: string;
    min: number;
    max: number;
    default: number;
    unit: string;
    step?: number;
    group?: string;
    scaling?: 'log' | 'linear';
    /** Set where the panel reads the raw fraction as a percentage. */
    shownAs?: 'percent';
};

export const FERMENTER_PARAMS: readonly FermenterParamDef[] = [
    // Oscillator
    { id: 'oscEngine', label: 'Engine', min: 0, max: 6, default: 0, unit: '', step: 1, group: 'osc' },
    { id: 'oscWaveform', label: 'Waveform', min: 0, max: 3, default: 1, unit: '', step: 1, group: 'osc' },
    { id: 'oscLevel', label: 'Osc Level', min: 0, max: 1, default: 0.8, unit: '', group: 'osc', shownAs: 'percent' },
    { id: 'oscCoarse', label: 'Coarse', min: -24, max: 24, default: 0, unit: 'st', step: 1, group: 'osc' },
    { id: 'oscFine', label: 'Fine', min: -100, max: 100, default: 0, unit: 'ct', group: 'osc' },
    {
        id: 'pulseWidth',
        label: 'Pulse Width',
        min: 0.05,
        max: 0.95,
        default: 0.5,
        unit: '',
        group: 'osc',
        shownAs: 'percent',
    },

    // Unison
    { id: 'unisonVoices', label: 'Unison', min: 1, max: 16, default: 1, unit: '', step: 1, group: 'unison' },
    { id: 'unisonDetune', label: 'Detune', min: 0, max: 100, default: 15, unit: 'ct', group: 'unison' },
    {
        id: 'unisonSpread',
        label: 'Spread',
        min: 0,
        max: 1,
        default: 0.7,
        unit: '',
        group: 'unison',
        shownAs: 'percent',
    },

    // Noise
    { id: 'noiseLevel', label: 'Noise', min: 0, max: 1, default: 0, unit: '', group: 'noise', shownAs: 'percent' },
    { id: 'noiseColor', label: 'Color', min: 0, max: 2, default: 0, unit: '', step: 1, group: 'noise' },

    // Drift
    { id: 'oscDrift', label: 'Drift', min: 0, max: 1, default: 0, unit: '', group: 'osc', shownAs: 'percent' },

    // Time-Domain Warp
    { id: 'warpMode', label: 'Warp Mode', min: 0, max: 6, default: 0, unit: '', step: 1, group: 'warp' },
    { id: 'warpAmount', label: 'Warp Amount', min: 0, max: 1, default: 0, unit: '', group: 'warp', shownAs: 'percent' },

    // Audio-Rate Modulation
    { id: 'audioModRate', label: 'AM/FM Rate', min: 0, max: 5000, default: 0, unit: 'Hz', group: 'audiomod' },
    {
        id: 'audioModDepth',
        label: 'AM/FM Depth',
        min: 0,
        max: 1,
        default: 0,
        unit: '',
        group: 'audiomod',
        shownAs: 'percent',
    },
    { id: 'audioModTarget', label: 'AM/FM Target', min: 0, max: 3, default: 0, unit: '', step: 1, group: 'audiomod' },

    // Additive
    { id: 'additivePartials', label: 'Partials', min: 1, max: 64, default: 32, unit: '', step: 1, group: 'additive' },
    { id: 'additiveTilt', label: 'Tilt', min: -6, max: 6, default: 0, unit: 'dB', group: 'additive' },
    {
        id: 'additiveOdd',
        label: 'Odd Emphasis',
        min: 0,
        max: 1,
        default: 0,
        unit: '',
        group: 'additive',
        shownAs: 'percent',
    },
    {
        id: 'additiveInharm',
        label: 'Inharmonicity',
        min: 0,
        max: 0.1,
        default: 0,
        unit: '',
        group: 'additive',
        shownAs: 'percent',
    },

    // Karplus-Strong
    { id: 'ksDamping', label: 'Damping', min: 0, max: 0.99, default: 0.5, unit: '', group: 'ks', shownAs: 'percent' },
    {
        id: 'ksBrightness',
        label: 'Brightness',
        min: 0.1,
        max: 1,
        default: 0.7,
        unit: '',
        group: 'ks',
        shownAs: 'percent',
    },

    // Granular
    { id: 'grainDensity', label: 'Density', min: 1, max: 100, default: 20, unit: '/s', group: 'granular' },
    { id: 'grainSize', label: 'Size', min: 5, max: 500, default: 50, unit: 'ms', group: 'granular' },
    {
        id: 'grainPosition',
        label: 'Position',
        min: 0,
        max: 1,
        default: 0,
        unit: '',
        group: 'granular',
        shownAs: 'percent',
    },
    {
        id: 'grainSpray',
        label: 'Spray',
        min: 0,
        max: 1,
        default: 0.1,
        unit: '',
        group: 'granular',
        shownAs: 'percent',
    },
    { id: 'grainPitchVar', label: 'Pitch Var', min: 0, max: 12, default: 0, unit: 'st', group: 'granular' },
    {
        id: 'grainPanSpread',
        label: 'Pan Spread',
        min: 0,
        max: 1,
        default: 0.5,
        unit: '',
        group: 'granular',
        shownAs: 'percent',
    },

    // Sampler
    { id: 'samplerMode', label: 'Play Mode', min: 0, max: 2, default: 0, unit: '', step: 1, group: 'sampler' },
    { id: 'samplerStart', label: 'Start', min: 0, max: 1, default: 0, unit: '', group: 'sampler', shownAs: 'percent' },
    { id: 'samplerEnd', label: 'End', min: 0, max: 1, default: 1, unit: '', group: 'sampler', shownAs: 'percent' },

    // Per-voice FX
    { id: 'voiceDrive', label: 'Voice Drive', min: 0, max: 10, default: 0, unit: '', group: 'voicefx' },

    // Filter
    { id: 'filterModel', label: 'Filter Model', min: 0, max: 5, default: 0, unit: '', step: 1, group: 'filter' },
    {
        id: 'filterCutoff',
        label: 'Cutoff',
        min: 20,
        max: 20000,
        default: 5000,
        unit: 'Hz',
        group: 'filter',
        scaling: 'log',
    },
    { id: 'filterResonance', label: 'Resonance', min: 0.5, max: 20, default: 1, unit: '', group: 'filter' },
    { id: 'filterMode', label: 'Filter Type', min: 0, max: 3, default: 0, unit: '', step: 1, group: 'filter' },
    { id: 'filterDrive', label: 'Drive', min: 0, max: 10, default: 0, unit: '', group: 'filter' },
    {
        id: 'filterKeytrack',
        label: 'Key Track',
        min: 0,
        max: 1,
        default: 0,
        unit: '',
        group: 'filter',
        shownAs: 'percent',
    },
    {
        id: 'filterEnvAmount',
        label: 'Env → Filter',
        min: -1,
        max: 1,
        default: 0.5,
        unit: '',
        group: 'filter',
        shownAs: 'percent',
    },

    // FM Engine
    { id: 'fmAlgorithm', label: 'FM Algorithm', min: 0, max: 7, default: 0, unit: '', step: 1, group: 'fm' },
    { id: 'fmRatio1', label: 'Op1 Ratio', min: 0.5, max: 16, default: 1, unit: '', group: 'fm' },
    { id: 'fmRatio2', label: 'Op2 Ratio', min: 0.5, max: 16, default: 2, unit: '', group: 'fm' },
    { id: 'fmRatio3', label: 'Op3 Ratio', min: 0.5, max: 16, default: 3, unit: '', group: 'fm' },
    { id: 'fmRatio4', label: 'Op4 Ratio', min: 0.5, max: 16, default: 4, unit: '', group: 'fm' },
    { id: 'fmLevel1', label: 'Op1 Level', min: 0, max: 1, default: 1, unit: '', group: 'fm', shownAs: 'percent' },
    { id: 'fmLevel2', label: 'Op2 Level', min: 0, max: 1, default: 0.8, unit: '', group: 'fm', shownAs: 'percent' },
    { id: 'fmLevel3', label: 'Op3 Level', min: 0, max: 1, default: 0.5, unit: '', group: 'fm', shownAs: 'percent' },
    { id: 'fmLevel4', label: 'Op4 Level', min: 0, max: 1, default: 0.3, unit: '', group: 'fm', shownAs: 'percent' },
    { id: 'fmFeedback', label: 'FM Feedback', min: 0, max: 1, default: 0, unit: '', group: 'fm', shownAs: 'percent' },
    { id: 'fmModAmount', label: 'FM Depth', min: 0, max: 4, default: 1, unit: '', group: 'fm' },

    // Amp ADSR
    { id: 'ampAttack', label: 'Attack', min: 0.001, max: 5, default: 0.01, unit: 's', group: 'ampEnv', scaling: 'log' },
    { id: 'ampDecay', label: 'Decay', min: 0.001, max: 5, default: 0.2, unit: 's', group: 'ampEnv', scaling: 'log' },
    { id: 'ampSustain', label: 'Sustain', min: 0, max: 1, default: 0.7, unit: '', group: 'ampEnv', shownAs: 'percent' },
    {
        id: 'ampRelease',
        label: 'Release',
        min: 0.001,
        max: 10,
        default: 0.3,
        unit: 's',
        group: 'ampEnv',
        scaling: 'log',
    },

    // Filter ADSR
    {
        id: 'filterAttack',
        label: 'Filter Attack',
        min: 0.001,
        max: 5,
        default: 0.01,
        unit: 's',
        group: 'filterEnv',
        scaling: 'log',
    },
    {
        id: 'filterDecay',
        label: 'Filter Decay',
        min: 0.001,
        max: 5,
        default: 0.3,
        unit: 's',
        group: 'filterEnv',
        scaling: 'log',
    },
    {
        id: 'filterSustain',
        label: 'Filter Sustain',
        min: 0,
        max: 1,
        default: 0,
        unit: '',
        group: 'filterEnv',
        shownAs: 'percent',
    },
    {
        id: 'filterRelease',
        label: 'Filter Release',
        min: 0.001,
        max: 10,
        default: 0.3,
        unit: 's',
        group: 'filterEnv',
        scaling: 'log',
    },

    // LFO
    { id: 'lfoRate', label: 'LFO Rate', min: 0, max: 5000, default: 0, unit: 'Hz', group: 'lfo' },
    { id: 'lfoShape', label: 'LFO Shape', min: 0, max: 3, default: 0, unit: '', step: 1, group: 'lfo' },
    {
        id: 'lfoPitchAmount',
        label: 'LFO → Pitch',
        min: -1,
        max: 1,
        default: 0,
        unit: '',
        group: 'lfo',
        shownAs: 'percent',
    },
    {
        id: 'lfoFilterAmount',
        label: 'LFO → Filter',
        min: -1,
        max: 1,
        default: 0,
        unit: '',
        group: 'lfo',
        shownAs: 'percent',
    },

    // MSEG
    {
        id: 'msegToFilter',
        label: 'MSEG → Filter',
        min: -1,
        max: 1,
        default: 0,
        unit: '',
        group: 'mseg',
        shownAs: 'percent',
    },

    // Step Sequencer
    { id: 'seqRate', label: 'Seq Rate', min: 0.5, max: 20, default: 4, unit: 'Hz', group: 'stepseq', scaling: 'log' },
    {
        id: 'seqToPitch',
        label: 'Seq → Pitch',
        min: -1,
        max: 1,
        default: 0,
        unit: '',
        group: 'stepseq',
        shownAs: 'percent',
    },

    // Portamento
    { id: 'portamentoTime', label: 'Glide', min: 0, max: 2, default: 0, unit: 's', group: 'porta' },
    { id: 'portamentoMode', label: 'Glide Mode', min: 0, max: 1, default: 0, unit: '', step: 1, group: 'porta' },

    // Reverb
    { id: 'reverbType', label: 'Reverb Type', min: 0, max: 1, default: 0, unit: '', step: 1, group: 'reverb' },
    { id: 'reverbMix', label: 'Reverb', min: 0, max: 1, default: 0.2, unit: '', group: 'reverb', shownAs: 'percent' },
    {
        id: 'reverbDecay',
        label: 'Reverb Decay',
        min: 0,
        max: 0.99,
        default: 0.5,
        unit: '',
        group: 'reverb',
        shownAs: 'percent',
    },

    // EQ
    { id: 'eqLowFreq', label: 'Low Freq', min: 20, max: 500, default: 100, unit: 'Hz', group: 'eq', scaling: 'log' },
    { id: 'eqLowGain', label: 'Low Gain', min: -24, max: 24, default: 0, unit: 'dB', group: 'eq' },
    { id: 'eqLowQ', label: 'Low Q', min: 0.1, max: 10, default: 1, unit: '', group: 'eq' },
    { id: 'eqMidFreq', label: 'Mid Freq', min: 200, max: 8000, default: 1000, unit: 'Hz', group: 'eq', scaling: 'log' },
    { id: 'eqMidGain', label: 'Mid Gain', min: -24, max: 24, default: 0, unit: 'dB', group: 'eq' },
    { id: 'eqMidQ', label: 'Mid Q', min: 0.1, max: 10, default: 1, unit: '', group: 'eq' },
    {
        id: 'eqHighFreq',
        label: 'High Freq',
        min: 2000,
        max: 20000,
        default: 8000,
        unit: 'Hz',
        group: 'eq',
        scaling: 'log',
    },
    { id: 'eqHighGain', label: 'High Gain', min: -24, max: 24, default: 0, unit: 'dB', group: 'eq' },
    { id: 'eqHighQ', label: 'High Q', min: 0.1, max: 10, default: 1, unit: '', group: 'eq' },

    // Delay
    {
        id: 'delayTime',
        label: 'Delay Time',
        min: 10,
        max: 2000,
        default: 375,
        unit: 'ms',
        group: 'delay',
        scaling: 'log',
    },
    {
        id: 'delayFeedback',
        label: 'Delay Feedback',
        min: 0,
        max: 0.95,
        default: 0.35,
        unit: '',
        group: 'delay',
        shownAs: 'percent',
    },
    { id: 'delayMix', label: 'Delay Mix', min: 0, max: 1, default: 0, unit: '', group: 'delay', shownAs: 'percent' },

    // Chorus
    { id: 'chorusRate', label: 'Chorus Rate', min: 0.1, max: 5, default: 1.2, unit: 'Hz', group: 'chorus' },
    {
        id: 'chorusDepth',
        label: 'Chorus Depth',
        min: 0,
        max: 1,
        default: 0.4,
        unit: '',
        group: 'chorus',
        shownAs: 'percent',
    },
    { id: 'chorusMix', label: 'Chorus Mix', min: 0, max: 1, default: 0, unit: '', group: 'chorus', shownAs: 'percent' },

    // Phaser
    { id: 'phaserRate', label: 'Phaser Rate', min: 0.1, max: 5, default: 0.5, unit: 'Hz', group: 'phaser' },
    {
        id: 'phaserDepth',
        label: 'Phaser Depth',
        min: 0,
        max: 1,
        default: 0.5,
        unit: '',
        group: 'phaser',
        shownAs: 'percent',
    },
    { id: 'phaserMix', label: 'Phaser Mix', min: 0, max: 1, default: 0, unit: '', group: 'phaser', shownAs: 'percent' },

    // Distortion
    { id: 'distDrive', label: 'Dist Drive', min: 0, max: 10, default: 0, unit: '', group: 'distortion' },
    {
        id: 'distTone',
        label: 'Dist Tone',
        min: 0,
        max: 1,
        default: 0.5,
        unit: '',
        group: 'distortion',
        shownAs: 'percent',
    },
    { id: 'distMix', label: 'Dist Mix', min: 0, max: 1, default: 0, unit: '', group: 'distortion', shownAs: 'percent' },

    // Compressor
    { id: 'compThreshold', label: 'Comp Threshold', min: -60, max: 0, default: -20, unit: 'dB', group: 'compressor' },
    { id: 'compRatio', label: 'Comp Ratio', min: 1, max: 20, default: 4, unit: ':1', group: 'compressor' },
    {
        id: 'compAttack',
        label: 'Comp Attack',
        min: 0.1,
        max: 100,
        default: 10,
        unit: 'ms',
        group: 'compressor',
        scaling: 'log',
    },
    {
        id: 'compRelease',
        label: 'Comp Release',
        min: 10,
        max: 1000,
        default: 100,
        unit: 'ms',
        group: 'compressor',
        scaling: 'log',
    },
    { id: 'compMix', label: 'Comp Mix', min: 0, max: 1, default: 0, unit: '', group: 'compressor', shownAs: 'percent' },

    // Stereo Width
    { id: 'stereoWidth', label: 'Width', min: 0, max: 2, default: 1, unit: '', group: 'width', shownAs: 'percent' },

    // Layer
    { id: 'activeLayer', label: 'Active Layer', min: 0, max: 3, default: 0, unit: '', step: 1, group: 'layer' },
    { id: 'numLayers', label: 'Layers', min: 1, max: 4, default: 1, unit: '', step: 1, group: 'layer' },
    {
        id: 'layerLevel',
        label: 'Layer Level',
        min: 0,
        max: 1,
        default: 1,
        unit: '',
        group: 'layer',
        shownAs: 'percent',
    },
    { id: 'layerPan', label: 'Layer Pan', min: -1, max: 1, default: 0, unit: '', group: 'layer' },

    // Chaos
    { id: 'chaosAmount', label: 'Chaos', min: 0, max: 1, default: 0, unit: '', group: 'chaos', shownAs: 'percent' },
    { id: 'chaosSpeed', label: 'Chaos Speed', min: 0.01, max: 10, default: 1, unit: '', group: 'chaos' },

    // Master
    { id: 'masterGain', label: 'Master', min: 0, max: 2, default: 1, unit: '', group: 'master', shownAs: 'percent' },
];
