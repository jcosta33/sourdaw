import { CLIP_GAIN_LAW, CLIP_MAX_GAIN, describeLevelLawDb } from '#/utils/audioLevelLaw';

import {
    CLIP_MUTATION_IDENTITY,
    DUAL_CLIPS_MUTATION_IDENTITY,
    MANY_CLIPS_MUTATION_IDENTITY,
    editableAudioClipTargetRules,
    editableClipTargetRules,
} from './clipDescriptors';
import { type ExecutableAppActionDescriptor } from './sharedDescriptorParts';

/** Clip property and destructive content edit commands. */
export const clipEditDescriptors = [
    {
        actionType: 'setClipGain',
        risk: 'bounded-reversible',
        description: `Set clip volume in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(CLIP_GAIN_LAW)}.`,
        intentPhrases: ['set clip gain', 'clip gain', 'set clip volume'],
        targetRules: editableClipTargetRules,
        valueRules: [
            { argument: 'gainDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'gain',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'percentage-only',
                levelForm: 'linear',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string' },
                gainDb: { type: 'number', description: `Absolute level. ${describeLevelLawDb(CLIP_GAIN_LAW)}` },
                deltaDb: {
                    type: 'number',
                    description: `Change relative to the clip's current gain, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(CLIP_GAIN_LAW)}`,
                },
                gain: {
                    type: 'number',
                    description: `Deprecated linear amplitude; prefer gainDb (absolute dB) or deltaDb (relative dB). 0.0 to ${String(CLIP_MAX_GAIN)}`,
                },
            },
            required: ['clipId'],
        },
    },
    {
        actionType: 'muteClip',
        risk: 'bounded-reversible',
        description: 'Mute or unmute an existing clip.',
        intentPhrases: ['mute clip', 'mute the clip', 'unmute clip', 'unmute the clip'],
        targetRules: editableClipTargetRules,
        valueRules: [
            {
                argument: 'muted',
                kind: 'boolean-intent',
                truePhrases: ['mute clip', 'mute the clip'],
                falsePhrases: ['unmute clip', 'unmute the clip'],
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked clip ID' },
                muted: { type: 'boolean', description: 'true=mute, false=unmute' },
            },
            required: ['clipId', 'muted'],
        },
    },
    {
        actionType: 'setClipColor',
        risk: 'bounded-reversible',
        description: 'Color-code an existing clip for visual organization.',
        intentPhrases: ['set clip color', 'set clip colour', 'color clip', 'colour clip'],
        targetRules: editableClipTargetRules,
        valueRules: [{ argument: 'color', kind: 'string-literal' }],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked clip ID' },
                color: { type: 'string', description: 'Six-digit hexadecimal color (for example #ff5500)' },
            },
            required: ['clipId', 'color'],
        },
    },
    {
        actionType: 'setClipFade',
        risk: 'bounded-reversible',
        description: 'Set explicit fade-in and fade-out durations on an existing clip.',
        intentPhrases: ['set clip fade', 'set clip fades'],
        targetRules: editableClipTargetRules,
        valueRules: [
            {
                argument: 'fadeInBeats',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                connector: 'from',
                keywords: ['fade in', 'fade-in'],
            },
            {
                argument: 'fadeOutBeats',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                connector: 'to',
                keywords: ['fade out', 'fade-out'],
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked clip ID' },
                fadeInBeats: {
                    type: 'number',
                    minimum: 0,
                    description: 'Non-negative fade-in duration no longer than half the clip',
                },
                fadeOutBeats: {
                    type: 'number',
                    minimum: 0,
                    description: 'Non-negative fade-out duration no longer than half the clip',
                },
            },
            required: ['clipId', 'fadeInBeats', 'fadeOutBeats'],
        },
    },
    {
        actionType: 'glueClips',
        risk: 'destructive-reversible',
        description: 'Replace exactly two adjacent plain MIDI clips with one reversible glued MIDI clip.',
        intentPhrases: [
            'glue clips',
            'glue the clips',
            'glue midi clips',
            'glue',
            'join clips',
            'join the clips',
            'join',
        ],
        targetRules: [
            {
                argument: 'clipIds',
                capability: 'editable-clip',
                cardinality: 'many',
            },
        ],
        parameters: {
            properties: {
                clipIds: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 2,
                    maxItems: 2,
                    uniqueItems: true,
                    description: 'Exactly two distinct adjacent plain MIDI clip IDs on the same MIDI track',
                },
            },
            required: ['clipIds'],
        },
    },
    {
        actionType: 'quantizeTransients',
        risk: 'destructive-reversible',
        description:
            'Cut one unlocked, unlooped audio clip at its detected transients and move each slice so its hit lands on an explicit beat grid, as one reversible edit; gaps left behind stay silent.',
        intentPhrases: [
            'quantize transients',
            'quantize the transients',
            'quantize audio',
            'quantize the audio',
            'quantize audio clip',
            'quantize the audio clip',
            'beat detective',
        ],
        targetRules: editableAudioClipTargetRules,
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true, match: 'exact' }],
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked, unlooped audio clip ID' },
                gridSize: {
                    type: 'number',
                    minimum: 1 / 32,
                    maximum: 4,
                    description: 'Quantize grid in beats, from 1/32 through 4 (0.25 is a sixteenth note)',
                },
                strength: {
                    type: 'number',
                    minimum: 0,
                    maximum: 1,
                    description: 'How far each hit moves toward its grid point, 0 through 1; defaults to 1',
                },
                swing: {
                    type: 'number',
                    minimum: 0,
                    maximum: 1,
                    description: 'Swing applied to off-beat grid points, 0 through 1; defaults to 0',
                },
                sensitivity: {
                    type: 'number',
                    minimum: 0,
                    maximum: 1,
                    description: 'Transient detection sensitivity, 0 through 1; defaults to 0.5',
                },
                minConfidence: {
                    type: 'number',
                    minimum: 0,
                    maximum: 1,
                    description: 'Lowest detection confidence a hit needs to be cut, 0 through 1; defaults to 0',
                },
                startBeat: { type: 'number', description: 'Optional song beat the quantized range starts at' },
                endBeat: {
                    type: 'number',
                    description: 'Optional song beat the quantized range ends at; later audio stays where it is',
                },
            },
            required: ['clipId', 'gridSize'],
        },
    },
    {
        actionType: 'stripSilence',
        risk: 'destructive-reversible',
        description:
            'Replace one unlocked audio clip with one clip per passage that rises above a peak threshold, removing the silence between them, as one reversible edit; the segments keep their source position, gain envelope and clip automation.',
        intentPhrases: [
            'strip silence',
            'strip the silence',
            'strip silence from',
            'remove silence',
            'remove the silence',
            'cut out the silence',
            'cut the silence',
        ],
        targetRules: editableAudioClipTargetRules,
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
                threshold: {
                    type: 'number',
                    minimum: -96,
                    maximum: 0,
                    description:
                        'Peak level in dBFS below which audio counts as silence, from -96 through 0; defaults to -40',
                },
                minDuration: {
                    type: 'number',
                    exclusiveMinimum: 0,
                    maximum: 16,
                    description:
                        'Shortest silence in beats that separates two segments, above 0 through 16; shorter gaps stay inside one segment; defaults to 0.5',
                },
            },
            required: ['clipId'],
        },
    },
    {
        actionType: 'crossfadeClips',
        risk: 'broad-reversible',
        description: 'Create a crossfade between two distinct unlocked clips.',
        intentPhrases: ['crossfade clips', 'crossfade clip', 'crossfade'],
        targetRules: [
            { argument: 'clipAId', capability: 'editable-clip', promptRole: 'source' },
            {
                argument: 'clipBId',
                capability: 'editable-clip',
                distinctFrom: 'clipAId',
                promptRole: 'destination',
            },
        ],
        valueRules: [
            {
                argument: 'durationBeats',
                kind: 'number-if-present',
                defaultWhenUnmentioned: 0.5,
                mayOmitWhenUnmentioned: true,
                match: 'exact',
            },
        ],
        parameters: {
            properties: {
                clipAId: { type: 'string', description: 'Existing unlocked source clip ID' },
                clipBId: { type: 'string', description: 'Existing unlocked destination clip ID' },
                durationBeats: {
                    type: 'number',
                    minimum: 0,
                    description: 'Optional non-negative crossfade duration in beats; defaults to 0.5',
                },
            },
            required: ['clipAId', 'clipBId'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const clipEditMutationIdentityRulesByType = {
    setClipGain: CLIP_MUTATION_IDENTITY,
    muteClip: CLIP_MUTATION_IDENTITY,
    setClipColor: CLIP_MUTATION_IDENTITY,
    setClipFade: CLIP_MUTATION_IDENTITY,
    glueClips: MANY_CLIPS_MUTATION_IDENTITY,
    quantizeTransients: CLIP_MUTATION_IDENTITY,
    stripSilence: CLIP_MUTATION_IDENTITY,
    crossfadeClips: DUAL_CLIPS_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const clipEditMutationIdempotenceByType = {
    setClipGain: true,
    muteClip: true,
    setClipColor: true,
    setClipFade: true,
    glueClips: false,
    quantizeTransients: false,
    stripSilence: false,
    crossfadeClips: false,
} as const;
