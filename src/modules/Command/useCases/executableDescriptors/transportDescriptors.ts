import { METRONOME_LEVEL_LAW, describeLevelLawDb } from '#/utils/audioLevelLaw';

import { type ExecutableAppActionDescriptor, SINGLETON_MUTATION_IDENTITY } from './sharedDescriptorParts';

/** Tempo map commands. */
export const transportTimingDescriptors = [
    {
        actionType: 'setTempo',
        risk: 'authority-sensitive',
        description:
            'Set the tempo in BPM. Range: 20–300. With a tempo map, edits the tempo event governing the playhead.',
        intentPhrases: ['set tempo', 'change tempo', 'tempo'],
        targetRules: [],
        valueRules: [{ argument: 'bpm', kind: 'number-if-present' }],
        parameters: { properties: { bpm: { type: 'number' } }, required: ['bpm'] },
    },
    {
        actionType: 'setTimeSignature',
        risk: 'authority-sensitive',
        description: 'Set the project time signature.',
        intentPhrases: [
            'set time signature',
            'set the time signature',
            'change time signature',
            'change the time signature',
            'set meter',
            'set the meter',
            'change meter',
            'change the meter',
        ],
        targetRules: [],
        valueRules: [{ argument: 'numerator', denominatorArgument: 'denominator', kind: 'time-signature' }],
        parameters: {
            properties: {
                numerator: { type: 'integer', description: 'Whole-number beat count from 1 through 32' },
                denominator: { type: 'integer', enum: [2, 4, 8, 16], description: 'Beat unit' },
            },
            required: ['numerator', 'denominator'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

/** Playback transport and playhead commands. */
export const transportPlaybackDescriptors = [
    {
        actionType: 'setPlayback',
        risk: 'authority-sensitive',
        description: 'Set transport playback to playing or paused.',
        intentPhrases: ['play', 'start playback', 'resume playback', 'pause', 'pause playback'],
        targetRules: [],
        valueRules: [
            {
                argument: 'playing',
                kind: 'boolean-intent',
                truePhrases: ['play', 'start playback', 'resume playback'],
                falsePhrases: ['pause', 'pause playback'],
            },
        ],
        parameters: {
            properties: {
                playing: { type: 'boolean', description: 'true=start or resume playback, false=pause playback' },
            },
            required: ['playing'],
        },
    },
    {
        actionType: 'stopPlayback',
        risk: 'authority-sensitive',
        description: 'Stop playback and return the playhead to the start.',
        intentPhrases: ['stop', 'stop playback', 'halt', 'halt playback'],
        targetRules: [],
        parameters: { properties: {}, required: [] },
    },
    {
        actionType: 'seekPlayhead',
        risk: 'authority-sensitive',
        description: 'Move the playhead to a specific nonnegative beat position.',
        intentPhrases: ['seek playhead', 'seek the playhead', 'move playhead', 'move the playhead'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', connector: 'beat', match: 'exact', requiredInPrompt: true },
        ],
        parameters: {
            properties: {
                beat: { type: 'number', minimum: 0, description: 'Beat position (bar 1 = beat 0)' },
            },
            required: ['beat'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

/** Loop, punch and metronome commands. */
export const transportLoopDescriptors = [
    {
        actionType: 'setLoopEnabled',
        risk: 'bounded-reversible',
        description:
            "Enable or disable the project loop; enabling with no valid loop region sets the region to the arrangement's clips, or one bar.",
        intentPhrases: [
            'enable loop',
            'enable the loop',
            'enable looping',
            'disable loop',
            'disable the loop',
            'disable looping',
            'turn loop on',
            'turn loop off',
        ],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable loop', 'enable the loop', 'enable looping', 'turn loop on'],
                falsePhrases: ['disable loop', 'disable the loop', 'disable looping', 'turn loop off'],
            },
        ],
        parameters: {
            properties: { enabled: { type: 'boolean', description: 'true=enable looping, false=disable looping' } },
            required: ['enabled'],
        },
    },
    {
        actionType: 'setLoopRegion',
        risk: 'bounded-reversible',
        description: 'Set project loop bounds without changing whether looping is enabled.',
        intentPhrases: ['set loop region', 'set the loop region', 'set loop', 'set the loop', 'change loop region'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'from' },
            { argument: 'endBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' },
        ],
        parameters: {
            properties: {
                startBeat: { type: 'number', description: 'Non-negative loop start beat' },
                endBeat: { type: 'number', description: 'Loop end beat, strictly after startBeat' },
            },
            required: ['startBeat', 'endBeat'],
        },
    },
    {
        actionType: 'setPunchIn',
        risk: 'authority-sensitive',
        description:
            'Set the punch-in endpoint at one explicit beat without changing whether punch recording is enabled.',
        intentPhrases: ['set punch in', 'set punch-in', 'move punch in', 'move punch-in'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', requiredInPrompt: true, match: 'exact', connector: 'beat' },
        ],
        parameters: {
            properties: {
                beat: {
                    type: 'number',
                    minimum: 0,
                    exclusiveMaximum: Number.MAX_VALUE,
                    description: 'Punch-in beat; may move punch-out later to preserve a valid region',
                },
            },
            required: ['beat'],
        },
    },
    {
        actionType: 'setPunchOut',
        risk: 'authority-sensitive',
        description:
            'Set the punch-out endpoint at one explicit beat without changing whether punch recording is enabled.',
        intentPhrases: ['set punch out', 'set punch-out', 'move punch out', 'move punch-out'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', requiredInPrompt: true, match: 'exact', connector: 'beat' },
        ],
        parameters: {
            properties: {
                beat: {
                    type: 'number',
                    exclusiveMinimum: 0,
                    maximum: Number.MAX_VALUE,
                    description: 'Punch-out beat; may move punch-in earlier to preserve a valid region',
                },
            },
            required: ['beat'],
        },
    },
    {
        actionType: 'setPunchEnabled',
        risk: 'authority-sensitive',
        description:
            'Enable or disable Transport Punch In/Out until changed without changing the punch region or background capture.',
        intentPhrases: [
            'enable punch in/out',
            'disable punch in/out',
            'turn punch in/out on',
            'turn punch in/out off',
            'enable punch mode',
            'disable punch mode',
            'turn punch mode on',
            'turn punch mode off',
        ],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable punch in/out', 'turn punch in/out on', 'enable punch mode', 'turn punch mode on'],
                falsePhrases: [
                    'disable punch in/out',
                    'turn punch in/out off',
                    'disable punch mode',
                    'turn punch mode off',
                ],
            },
        ],
        parameters: {
            properties: {
                enabled: {
                    type: 'boolean',
                    description: 'true=enable Transport Punch In/Out, false=disable; punch endpoints remain unchanged',
                },
            },
            required: ['enabled'],
        },
    },
    {
        actionType: 'setMetronomeEnabled',
        risk: 'bounded-reversible',
        description: 'Enable or disable the metronome.',
        intentPhrases: ['enable metronome', 'enable the metronome', 'disable metronome', 'disable the metronome'],
        targetRules: [],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable metronome', 'enable the metronome'],
                falsePhrases: ['disable metronome', 'disable the metronome'],
            },
        ],
        parameters: {
            properties: { enabled: { type: 'boolean', description: 'true=enable, false=disable' } },
            required: ['enabled'],
        },
    },
    {
        actionType: 'setMetronomeVolume',
        risk: 'bounded-reversible',
        description: `Set metronome volume in decibels. Exactly one of volumeDb, deltaDb, or volume. ${describeLevelLawDb(METRONOME_LEVEL_LAW)}.`,
        intentPhrases: [
            'set metronome volume',
            'set the metronome volume',
            'change metronome volume',
            'turn the metronome volume down',
            'turn the metronome volume up',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'volumeDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'volume',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'percentage-only',
                levelForm: 'linear',
            },
        ],
        parameters: {
            properties: {
                volumeDb: {
                    type: 'number',
                    description: `Absolute metronome level. ${describeLevelLawDb(METRONOME_LEVEL_LAW)}`,
                },
                deltaDb: {
                    type: 'number',
                    description: 'Relative change in decibels from the current metronome level.',
                },
                volume: { type: 'number', description: 'Deprecated linear volume from 0.0 to 1.0; prefer decibels.' },
            },
            required: [],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const transportMutationIdentityRulesByType = {
    setTempo: SINGLETON_MUTATION_IDENTITY,
    setTimeSignature: SINGLETON_MUTATION_IDENTITY,
    setPlayback: SINGLETON_MUTATION_IDENTITY,
    stopPlayback: SINGLETON_MUTATION_IDENTITY,
    seekPlayhead: SINGLETON_MUTATION_IDENTITY,
    setLoopEnabled: SINGLETON_MUTATION_IDENTITY,
    setLoopRegion: SINGLETON_MUTATION_IDENTITY,
    setPunchIn: SINGLETON_MUTATION_IDENTITY,
    setPunchOut: SINGLETON_MUTATION_IDENTITY,
    setPunchEnabled: SINGLETON_MUTATION_IDENTITY,
    setMetronomeEnabled: SINGLETON_MUTATION_IDENTITY,
    setMetronomeVolume: SINGLETON_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const transportMutationIdempotenceByType = {
    setTempo: true,
    setTimeSignature: true,
    setPlayback: true,
    stopPlayback: false,
    seekPlayhead: false,
    setLoopEnabled: true,
    setLoopRegion: true,
    setPunchIn: true,
    setPunchOut: true,
    setPunchEnabled: true,
    setMetronomeEnabled: true,
    setMetronomeVolume: true,
} as const;
