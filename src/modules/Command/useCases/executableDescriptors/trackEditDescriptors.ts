import {
    FADER_GAIN_RANGE_DESCRIPTION,
    FADER_MAX_GAIN_LABEL,
    TRACK_FADER_LAW,
    describeLevelLawDb,
} from '#/utils/audioLevelLaw';

import {
    type ExecutableAppActionDescriptor,
    existingTrackTargetRules,
    SINGLETON_MUTATION_IDENTITY,
    TRACK_MUTATION_IDENTITY,
    trackTargetRules,
} from './sharedDescriptorParts';

/** Track identity and state edit commands. */
export const trackEditDescriptors = [
    {
        actionType: 'renameTrack',
        risk: 'bounded-reversible',
        description: 'Rename a track.',
        intentPhrases: ['rename'],
        targetRules: [{ argument: 'trackId', capability: 'track', promptRole: 'source' }],
        valueRules: [{ argument: 'name', kind: 'text-after-connector', connector: 'to' }],
        parameters: {
            properties: { trackId: { type: 'string' }, name: { type: 'string' } },
            required: ['trackId', 'name'],
        },
    },
    {
        actionType: 'muteTrack',
        risk: 'bounded-reversible',
        description: 'Mute or unmute a track.',
        intentPhrases: ['mute', 'unmute'],
        targetRules: trackTargetRules,
        valueRules: [
            {
                argument: 'muted',
                kind: 'boolean-intent',
                truePhrases: ['mute'],
                falsePhrases: ['unmute'],
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                muted: { type: 'boolean', description: 'true=mute, false=unmute' },
            },
            required: ['trackId', 'muted'],
        },
    },
    {
        actionType: 'soloTrack',
        risk: 'bounded-reversible',
        description: 'Solo or unsolo a track (only hear this track).',
        intentPhrases: ['solo', 'unsolo'],
        targetRules: trackTargetRules,
        valueRules: [
            {
                argument: 'soloed',
                kind: 'boolean-intent',
                truePhrases: ['solo'],
                falsePhrases: ['unsolo'],
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                soloed: { type: 'boolean', description: 'true=solo, false=unsolo' },
            },
            required: ['trackId', 'soloed'],
        },
    },
    {
        actionType: 'selectTake',
        risk: 'bounded-reversible',
        description: "Select one take as a track's active comp take.",
        intentPhrases: ['select take', 'set active take', 'comp take'],
        targetRules: trackTargetRules,
        parameters: {
            properties: {
                trackId: { type: 'string' },
                takeId: { type: 'string', description: "Existing take ID on that track's take lane" },
            },
            required: ['trackId', 'takeId'],
        },
    },
    {
        actionType: 'setCompRegion',
        risk: 'bounded-reversible',
        description: "Select one take for a bounded interval on an existing track's comp lane.",
        discoverability: 'hidden',
        intentPhrases: [],
        targetRules: existingTrackTargetRules,
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: {
                trackId: { type: 'string' },
                takeId: { type: 'string', description: "Existing take ID on that track's take lane" },
                startBeat: { type: 'number', minimum: 0 },
                endBeat: { type: 'number', exclusiveMinimum: 0 },
            },
            required: ['trackId', 'takeId', 'startBeat', 'endBeat'],
        },
    },
    {
        actionType: 'removeCompRegion',
        risk: 'bounded-reversible',
        description: "Remove one existing interval from a track's comp lane.",
        discoverability: 'hidden',
        intentPhrases: [],
        targetRules: existingTrackTargetRules,
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: { trackId: { type: 'string' }, startBeat: { type: 'number', minimum: 0 } },
            required: ['trackId', 'startBeat'],
        },
    },
    {
        actionType: 'setSoloSafe',
        risk: 'bounded-reversible',
        description: 'Enable or disable solo-safe protection for a track.',
        intentPhrases: ['enable solo safe', 'disable solo safe', 'make solo safe', 'remove solo safe'],
        targetRules: existingTrackTargetRules,
        valueRules: [
            {
                argument: 'soloSafe',
                kind: 'boolean-intent',
                truePhrases: ['enable solo safe', 'make solo safe'],
                falsePhrases: ['disable solo safe', 'remove solo safe'],
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                soloSafe: { type: 'boolean', description: 'true=enable solo safe, false=disable solo safe' },
            },
            required: ['trackId', 'soloSafe'],
        },
    },
    {
        actionType: 'clearSolos',
        risk: 'broad-reversible',
        description: 'Unsolo every currently soloed track.',
        intentPhrases: ['clear all solos', 'unsolo all tracks', 'unsolo everything'],
        targetRules: [],
        parameters: { properties: {}, required: [] },
    },
    {
        actionType: 'armTrack',
        risk: 'authority-sensitive',
        description: 'Arm or disarm a track for recording.',
        intentPhrases: ['arm for recording', 'arm', 'disarm'],
        targetRules: [{ argument: 'trackId', capability: 'armable-track' }],
        valueRules: [
            {
                argument: 'armed',
                kind: 'boolean-intent',
                truePhrases: ['arm for recording', 'arm'],
                falsePhrases: ['disarm'],
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                armed: { type: 'boolean', description: 'true=arm, false=disarm' },
            },
            required: ['trackId', 'armed'],
        },
    },
    {
        actionType: 'duplicateTrack',
        risk: 'broad-reversible',
        description: 'Duplicate a track with all clips and devices.',
        intentPhrases: ['duplicate', 'copy'],
        targetRules: [{ argument: 'trackId', capability: 'duplicable-track' }],
        parameters: { properties: { trackId: { type: 'string' } }, required: ['trackId'] },
    },
    {
        actionType: 'setTrackGain',
        risk: 'bounded-reversible',
        description: `Set track volume in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(TRACK_FADER_LAW)}.`,
        intentPhrases: ['gain', 'volume', 'louder', 'quieter', 'raise', 'lower', 'turn up', 'turn down'],
        levelIntentPhrases: [
            'put',
            'bring up',
            'bring down',
            'bump up',
            'bump down',
            'take up',
            'take down',
            'pull up',
            'pull down',
            'nudge up',
            'nudge down',
        ],
        referencedLevelIntentPhrases: ['set {reference} to', '{reference} up', '{reference} down'],
        targetRules: trackTargetRules,
        valueRules: [
            { argument: 'gainDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            {
                argument: 'deltaDb',
                kind: 'number-if-present',
                requiredInPrompt: true,
                levelForm: 'relative-decibel',
                qualitativeDirection: 'track-gain',
            },
            {
                argument: 'gain',
                kind: 'number-if-present',
                scale: 'unit-interval',
                levelForm: 'linear',
                qualitativeDirection: 'track-gain',
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                gainDb: { type: 'number', description: `Absolute level. ${describeLevelLawDb(TRACK_FADER_LAW)}` },
                deltaDb: {
                    type: 'number',
                    description: `Change relative to the track's current level, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(TRACK_FADER_LAW)}`,
                },
                gain: {
                    type: 'number',
                    description: `Deprecated linear amplitude; prefer gainDb (absolute dB) or deltaDb (relative dB). ${FADER_GAIN_RANGE_DESCRIPTION}, ${FADER_MAX_GAIN_LABEL}=max`,
                },
            },
            required: ['trackId'],
        },
    },
    {
        actionType: 'setTrackPan',
        risk: 'bounded-reversible',
        description: 'Pan a track left/right. -50=hard left, 0=center, 50=hard right.',
        intentPhrases: ['pan', 'left', 'right', 'center'],
        targetRules: trackTargetRules,
        valueRules: [
            { argument: 'pan', kind: 'number-if-present', direction: 'pan', qualitativeDirection: 'track-pan' },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                pan: { type: 'number', description: '-50 to 50' },
            },
            required: ['trackId', 'pan'],
        },
    },
    {
        actionType: 'setTrackColor',
        risk: 'bounded-reversible',
        description: 'Color-code a track for visual organization.',
        intentPhrases: ['color', 'colour'],
        targetRules: trackTargetRules,
        valueRules: [{ argument: 'color', kind: 'string-literal' }],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                color: { type: 'string', description: 'Six-digit hexadecimal color (for example #ff5500)' },
            },
            required: ['trackId', 'color'],
        },
    },
    {
        actionType: 'reorderTrack',
        risk: 'bounded-reversible',
        description: 'Move a track to a new position in the track list.',
        intentPhrases: ['reorder', 'move'],
        targetRules: trackTargetRules,
        valueRules: [{ argument: 'newIndex', kind: 'number-if-present' }],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                newIndex: { type: 'number', description: '0-based index in the track list' },
            },
            required: ['trackId', 'newIndex'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const trackEditMutationIdentityRulesByType = {
    renameTrack: TRACK_MUTATION_IDENTITY,
    muteTrack: TRACK_MUTATION_IDENTITY,
    soloTrack: TRACK_MUTATION_IDENTITY,
    selectTake: TRACK_MUTATION_IDENTITY,
    setCompRegion: TRACK_MUTATION_IDENTITY,
    removeCompRegion: TRACK_MUTATION_IDENTITY,
    setSoloSafe: TRACK_MUTATION_IDENTITY,
    clearSolos: SINGLETON_MUTATION_IDENTITY,
    armTrack: TRACK_MUTATION_IDENTITY,
    duplicateTrack: TRACK_MUTATION_IDENTITY,
    setTrackGain: TRACK_MUTATION_IDENTITY,
    setTrackPan: TRACK_MUTATION_IDENTITY,
    setTrackColor: TRACK_MUTATION_IDENTITY,
    reorderTrack: TRACK_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const trackEditMutationIdempotenceByType = {
    renameTrack: false,
    muteTrack: true,
    soloTrack: true,
    selectTake: true,
    setCompRegion: false,
    removeCompRegion: false,
    setSoloSafe: true,
    clearSolos: false,
    armTrack: true,
    duplicateTrack: false,
    setTrackGain: true,
    setTrackPan: true,
    setTrackColor: true,
    reorderTrack: false,
} as const;
