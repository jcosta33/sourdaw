import {
    CLIP_MUTATION_IDENTITY,
    editableAudioClipTargetRules,
    editableClipTargetRules,
    clipTargetRules,
} from './clipDescriptors';
import { type ExecutableAppActionDescriptor } from './sharedDescriptorParts';

/** Clip transform, loop, gain-analysis and fitting commands. */
export const clipTransformDescriptors = [
    {
        actionType: 'lockClip',
        risk: 'bounded-reversible',
        description: 'Lock or unlock an existing clip.',
        intentPhrases: ['lock clip', 'lock the clip', 'unlock clip', 'unlock the clip'],
        targetRules: clipTargetRules,
        valueRules: [
            {
                argument: 'locked',
                kind: 'boolean-intent',
                truePhrases: ['lock clip', 'lock the clip'],
                falsePhrases: ['unlock clip', 'unlock the clip'],
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing clip ID' },
                locked: { type: 'boolean', description: 'true=lock, false=unlock' },
            },
            required: ['clipId', 'locked'],
        },
    },
    {
        actionType: 'setClipLoop',
        risk: 'bounded-reversible',
        description: 'Enable or disable looping on an existing clip.',
        intentPhrases: ['enable clip loop', 'disable clip loop'],
        targetRules: editableClipTargetRules,
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable clip loop'],
                falsePhrases: ['disable clip loop'],
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked clip ID' },
                enabled: { type: 'boolean', description: 'true=enable looping, false=disable looping' },
            },
            required: ['clipId', 'enabled'],
        },
    },
    {
        actionType: 'setClipLoopLength',
        risk: 'bounded-reversible',
        description:
            'Set the explicit loop length in beats on one existing unlocked audio or MIDI clip without enabling looping or changing clip geometry.',
        intentPhrases: [
            'set clip loop length',
            'set the clip loop length',
            'set selected clip loop length',
            'change clip loop length',
            'change the clip loop length',
            'clip loop length',
        ],
        targetRules: editableClipTargetRules,
        valueRules: [
            {
                argument: 'loopLength',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                unit: 'beat-duration',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked audio or MIDI clip ID' },
                loopLength: {
                    type: 'number',
                    minimum: 1 / 480,
                    description: 'Explicit loop length in beats, at least one project tick',
                },
            },
            required: ['clipId', 'loopLength'],
        },
    },
    {
        actionType: 'normalizeClip',
        risk: 'destructive-reversible',
        description: 'Non-destructively normalize one unlocked audio clip.',
        intentPhrases: ['normalize clip', 'normalise clip', 'normalize the clip', 'normalise the clip'],
        targetRules: editableAudioClipTargetRules,
        valueRules: [
            {
                argument: 'mode',
                kind: 'enum-if-present',
                values: ['peak', 'rms', 'lufs'],
                defaultWhenUnmentioned: 'peak',
                mayOmitWhenUnmentioned: true,
            },
            {
                argument: 'targetDb',
                kind: 'number-if-present',
                defaultWhenUnmentioned: -14,
                mayOmitWhenUnmentioned: true,
                match: 'exact',
                connector: 'to',
                keywords: ['target', 'at'],
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
                mode: {
                    type: 'string',
                    enum: ['peak', 'rms', 'lufs'],
                    description: 'Normalization measurement; defaults to peak',
                },
                targetDb: {
                    type: 'number',
                    minimum: -60,
                    maximum: 0,
                    description: 'Optional RMS or LUFS target from -60 through 0 dB; defaults to -14',
                },
            },
            required: ['clipId'],
        },
    },
    {
        actionType: 'setClipStretchMode',
        risk: 'broad-reversible',
        description: 'Set the playback stretch mode of one unlocked audio clip.',
        intentPhrases: [
            'set clip stretch mode',
            'set the clip stretch mode',
            'set clip to repitch',
            'set the clip to repitch',
            'set clip to timestretch',
            'set the clip to timestretch',
            'set clip stretch off',
            'set the clip stretch off',
        ],
        targetRules: editableAudioClipTargetRules,
        valueRules: [
            {
                argument: 'mode',
                kind: 'enum-if-present',
                values: ['off', 'repitch', 'timestretch'],
                aliases: {
                    repitch: ['re-pitch', 're pitch'],
                    timestretch: ['time-stretch', 'time stretch'],
                },
                requiredInPrompt: true,
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
                mode: {
                    type: 'string',
                    enum: ['off', 'repitch', 'timestretch'],
                    description: 'Playback stretch mode',
                },
            },
            required: ['clipId', 'mode'],
        },
    },
    {
        actionType: 'setClipStretchRatio',
        risk: 'broad-reversible',
        description: 'Set the non-destructive time-stretch ratio of one unlocked audio clip.',
        intentPhrases: [
            'set clip stretch ratio',
            'set the clip stretch ratio',
            'time stretch clip',
            'time stretch the clip',
            'stretch clip',
        ],
        targetRules: editableAudioClipTargetRules,
        valueRules: [
            {
                argument: 'ratio',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                unit: 'stretch-ratio',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
                ratio: {
                    type: 'number',
                    minimum: 0.25,
                    maximum: 4,
                    description: 'Time-stretch ratio from 0.25 through 4',
                },
            },
            required: ['clipId', 'ratio'],
        },
    },
    {
        actionType: 'fitClipToBeats',
        risk: 'broad-reversible',
        description: 'Fit one unlocked audio clip to an explicit duration in beats.',
        intentPhrases: [
            'fit clip to',
            'fit the clip to',
            'fit clip to beats',
            'fit the clip to beats',
            'fit clip duration',
            'fit the clip duration',
        ],
        targetRules: editableAudioClipTargetRules,
        valueRules: [
            {
                argument: 'targetBeats',
                kind: 'number-if-present',
                requiredInPrompt: true,
                match: 'exact',
                unit: 'beat-duration',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked audio clip ID' },
                targetBeats: {
                    type: 'number',
                    exclusiveMinimum: 0,
                    description: 'Target clip duration in beats; must be greater than 0',
                },
            },
            required: ['clipId', 'targetBeats'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const clipTransformMutationIdentityRulesByType = {
    lockClip: CLIP_MUTATION_IDENTITY,
    setClipLoop: CLIP_MUTATION_IDENTITY,
    setClipLoopLength: CLIP_MUTATION_IDENTITY,
    normalizeClip: CLIP_MUTATION_IDENTITY,
    setClipStretchMode: CLIP_MUTATION_IDENTITY,
    setClipStretchRatio: CLIP_MUTATION_IDENTITY,
    fitClipToBeats: CLIP_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const clipTransformMutationIdempotenceByType = {
    lockClip: true,
    setClipLoop: true,
    setClipLoopLength: true,
    normalizeClip: false,
    setClipStretchMode: true,
    setClipStretchRatio: true,
    fitClipToBeats: false,
} as const;
