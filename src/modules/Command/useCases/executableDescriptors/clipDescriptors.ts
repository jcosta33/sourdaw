import {
    createParentTrackResourceReferenceIdentity,
    type ExecutableAppActionDescriptor,
    type ExecutableAppActionTargetRule,
    TRACK_RESOURCE_REFERENCE_IDENTITY,
} from './sharedDescriptorParts';

export const clipTargetRules = [
    { argument: 'clipId', capability: 'clip' },
] as const satisfies readonly ExecutableAppActionTargetRule[];

export const editableClipTargetRules = [
    { argument: 'clipId', capability: 'editable-clip' },
] as const satisfies readonly ExecutableAppActionTargetRule[];

export const editableAudioClipTargetRules = [
    { argument: 'clipId', capability: 'editable-audio-clip' },
] as const satisfies readonly ExecutableAppActionTargetRule[];

export const CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY = createParentTrackResourceReferenceIdentity([
    'clip',
    'editable-clip',
    'editable-audio-clip',
    'editable-midi-clip',
]);
export const CLIP_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'clipId' }], resourceFamily: 'clip' },
    ...CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
export const MANY_CLIPS_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'clipIds', cardinality: 'many' }], resourceFamily: 'clip' },
    ...CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
export const DUAL_CLIPS_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'clipAId' }], resourceFamily: 'clip' },
    { arguments: [{ argument: 'clipBId' }], resourceFamily: 'clip' },
    ...CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
export const MANY_CLIP_PLACEMENTS_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'moves', cardinality: 'many' }], resourceFamily: 'clip' },
    ...CLIP_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;

/** Clip lifecycle and placement commands. */
export const clipDescriptors = [
    {
        actionType: 'addClip',
        risk: 'bounded-reversible',
        description: 'Create one empty MIDI clip on an existing MIDI track over an explicit beat range.',
        intentPhrases: ['add midi clip', 'add a midi clip', 'create midi clip', 'create a midi clip'],
        targetRules: [{ argument: 'trackId', capability: 'track', promptRole: 'container' }],
        valueRules: [
            { argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'from' },
            { argument: 'endBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' },
            {
                argument: 'name',
                kind: 'text-after-keyword-if-present',
                keywords: ['named', 'called'],
                requiredInPrompt: true,
                terminators: ['on', 'to', 'into', 'from'],
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing MIDI track ID' },
                startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
                endBeat: { type: 'number', minimum: 0, description: 'Absolute end beat, strictly after startBeat' },
                name: { type: 'string', description: 'Explicit clip name' },
                binding: {
                    type: 'string',
                    pattern: '^[a-z][a-z0-9-]{0,63}$',
                    description:
                        'Optional plan-local name. Later calls may target this newly created clip as $<binding>.',
                },
            },
            required: ['trackId', 'startBeat', 'endBeat', 'name'],
        },
    },
    {
        actionType: 'duplicateClip',
        risk: 'bounded-reversible',
        description: 'Duplicate an existing clip immediately after itself.',
        intentPhrases: ['duplicate clip', 'copy clip'],
        targetRules: clipTargetRules,
        parameters: {
            properties: { clipId: { type: 'string', description: 'Existing clip ID' } },
            required: ['clipId'],
        },
    },
    {
        actionType: 'duplicateClipToNextBar',
        risk: 'bounded-reversible',
        description: 'Duplicate an existing clip at the next bar boundary.',
        intentPhrases: ['duplicate clip to next bar', 'copy clip to next bar', 'duplicate to next bar'],
        targetRules: clipTargetRules,
        parameters: {
            properties: { clipId: { type: 'string', description: 'Existing clip ID' } },
            required: ['clipId'],
        },
    },
    {
        actionType: 'removeClip',
        risk: 'destructive-reversible',
        description: 'Delete a clip and its project-owned MIDI data.',
        intentPhrases: ['delete clip', 'remove clip', 'delete', 'remove'],
        targetRules: editableClipTargetRules,
        parameters: {
            properties: { clipId: { type: 'string', description: 'Existing unlocked clip ID' } },
            required: ['clipId'],
        },
    },
    {
        actionType: 'moveClip',
        risk: 'bounded-reversible',
        description: 'Move one unlocked clip to an absolute beat on an existing clip-host track.',
        intentPhrases: [
            'move clip',
            'move the clip',
            'move selected clip',
            'move the selected clip',
            'move current clip',
            'move the current clip',
            'move this clip',
        ],
        targetRules: [
            { argument: 'clipId', capability: 'editable-clip', promptRole: 'source' },
            { argument: 'trackId', capability: 'track', allowBatchLocal: false, promptRole: 'destination' },
        ],
        valueRules: [
            {
                argument: 'startBeat',
                kind: 'number-if-present',
                requiredInPrompt: true,
                connector: 'beat',
                match: 'exact',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked clip ID' },
                trackId: { type: 'string', description: 'Existing destination track ID that accepts clips' },
                startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute destination beat' },
            },
            required: ['clipId', 'trackId', 'startBeat'],
        },
    },
    {
        actionType: 'splitClip',
        risk: 'bounded-reversible',
        description:
            "Split one unlocked clip at an explicit absolute beat inside the clip. Audio clips split at the nearest zero crossing when the clip's audio buffer is available; otherwise they split at the requested beat.",
        intentPhrases: [
            'split clip',
            'split the clip',
            'split selected clip',
            'split the selected clip',
            'split current clip',
            'split the current clip',
            'split this clip',
            'cut clip',
            'cut the clip',
        ],
        targetRules: editableClipTargetRules,
        valueRules: [
            {
                argument: 'beat',
                kind: 'number-if-present',
                requiredInPrompt: true,
                connector: 'beat',
                match: 'exact',
            },
        ],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing unlocked clip ID' },
                beat: {
                    type: 'number',
                    minimum: 0,
                    description:
                        'Absolute beat strictly inside the clip; audio uses the nearest zero crossing when the audio buffer is available, otherwise the requested beat',
                },
            },
            required: ['clipId', 'beat'],
        },
    },
    {
        actionType: 'renameClip',
        risk: 'bounded-reversible',
        description: 'Rename an existing clip.',
        intentPhrases: ['rename clip'],
        targetRules: [{ argument: 'clipId', capability: 'editable-clip', promptRole: 'source' }],
        valueRules: [{ argument: 'name', kind: 'text-after-connector', connector: 'to' }],
        parameters: {
            properties: { clipId: { type: 'string' }, name: { type: 'string' } },
            required: ['clipId', 'name'],
        },
    },
    {
        actionType: 'trimClipStart',
        risk: 'bounded-reversible',
        description: 'Trim the start of an existing clip to an absolute beat.',
        intentPhrases: ['trim clip start', 'trim start'],
        targetRules: editableClipTargetRules,
        valueRules: [{ argument: 'newStartBeat', kind: 'number-if-present', requiredInPrompt: true }],
        parameters: {
            properties: { clipId: { type: 'string' }, newStartBeat: { type: 'number', description: 'Absolute beat' } },
            required: ['clipId', 'newStartBeat'],
        },
    },
    {
        actionType: 'trimClipEnd',
        risk: 'bounded-reversible',
        description: 'Trim the end of an existing clip to an absolute beat.',
        intentPhrases: ['trim clip end', 'trim end'],
        targetRules: editableClipTargetRules,
        valueRules: [{ argument: 'newEndBeat', kind: 'number-if-present', requiredInPrompt: true }],
        parameters: {
            properties: { clipId: { type: 'string' }, newEndBeat: { type: 'number', description: 'Absolute beat' } },
            required: ['clipId', 'newEndBeat'],
        },
    },
    {
        actionType: 'nudgeClip',
        risk: 'bounded-reversible',
        description: 'Move an existing clip by an explicit number of beats.',
        intentPhrases: ['nudge clip', 'nudge'],
        targetRules: editableClipTargetRules,
        valueRules: [{ argument: 'beats', kind: 'number-if-present', requiredInPrompt: true }],
        parameters: {
            properties: { clipId: { type: 'string' }, beats: { type: 'number', description: 'Signed beat delta' } },
            required: ['clipId', 'beats'],
        },
    },
    {
        actionType: 'slipClipContent',
        risk: 'bounded-reversible',
        description:
            "Slip an existing clip's content by setting its content offset in beats without moving the clip's boundaries.",
        intentPhrases: ['slip clip', 'slip clip content'],
        targetRules: editableClipTargetRules,
        valueRules: [{ argument: 'offset', kind: 'number-if-present', requiredInPrompt: true }],
        parameters: {
            properties: {
                clipId: { type: 'string' },
                clipType: { type: 'string', enum: ['audio', 'midi'], description: 'Which content offset to slide' },
                offset: { type: 'number', description: 'New content offset in beats' },
            },
            required: ['clipId', 'clipType', 'offset'],
        },
    },
    {
        actionType: 'drawClip',
        risk: 'bounded-reversible',
        description: 'Create one new empty clip with an explicit type and beat range on an existing clip-host track.',
        intentPhrases: ['draw clip', 'draw a clip', 'create clip', 'create a clip'],
        targetRules: [{ argument: 'trackId', capability: 'track', promptRole: 'container' }],
        valueRules: [
            { argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'from' },
            { argument: 'endBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' },
            {
                argument: 'name',
                kind: 'text-after-keyword-if-present',
                keywords: ['named', 'called'],
                requiredInPrompt: true,
                terminators: ['on', 'to', 'into', 'from'],
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing clip-host track ID' },
                startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
                endBeat: { type: 'number', minimum: 0, description: 'Absolute end beat, strictly after startBeat' },
                name: { type: 'string', description: 'Clip display name' },
                type: { type: 'string', enum: ['audio', 'midi'], description: 'Clip type matching the track kind' },
            },
            required: ['trackId', 'startBeat', 'endBeat', 'name', 'type'],
        },
    },
    {
        actionType: 'duplicateClipAt',
        risk: 'bounded-reversible',
        description: 'Duplicate an existing clip to an explicit destination track and absolute start beat.',
        intentPhrases: ['duplicate clip to', 'copy clip to'],
        targetRules: [
            { argument: 'clipId', capability: 'editable-clip', promptRole: 'source' },
            { argument: 'destinationTrackId', capability: 'track', allowBatchLocal: false, promptRole: 'destination' },
        ],
        valueRules: [{ argument: 'startBeat', kind: 'number-if-present', requiredInPrompt: true, connector: 'to' }],
        parameters: {
            properties: {
                clipId: { type: 'string', description: 'Existing clip ID' },
                destinationTrackId: { type: 'string', description: 'Destination track ID' },
                startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
            },
            required: ['clipId', 'destinationTrackId', 'startBeat'],
        },
    },
    {
        actionType: 'moveClips',
        risk: 'bounded-reversible',
        description: 'Move several existing clips to explicit tracks and absolute start beats in one step.',
        intentPhrases: ['move clips', 'move the clips', 'move selected clips'],
        targetRules: [{ argument: 'moves', capability: 'editable-clip', cardinality: 'many' }],
        valueRules: [],
        parameters: {
            properties: {
                moves: {
                    type: 'array',
                    description: 'One target placement per clip',
                    items: {
                        type: 'object',
                        properties: {
                            clipId: { type: 'string', description: 'Existing clip ID' },
                            trackId: { type: 'string', description: 'Destination track ID' },
                            startBeat: { type: 'number', minimum: 0, description: 'Non-negative absolute start beat' },
                        },
                        required: ['clipId', 'trackId', 'startBeat'],
                    },
                },
            },
            required: ['moves'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const clipMutationIdentityRulesByType = {
    addClip: TRACK_RESOURCE_REFERENCE_IDENTITY,
    duplicateClip: CLIP_MUTATION_IDENTITY,
    duplicateClipToNextBar: CLIP_MUTATION_IDENTITY,
    removeClip: CLIP_MUTATION_IDENTITY,
    moveClip: CLIP_MUTATION_IDENTITY,
    splitClip: CLIP_MUTATION_IDENTITY,
    renameClip: CLIP_MUTATION_IDENTITY,
    trimClipStart: CLIP_MUTATION_IDENTITY,
    trimClipEnd: CLIP_MUTATION_IDENTITY,
    nudgeClip: CLIP_MUTATION_IDENTITY,
    slipClipContent: CLIP_MUTATION_IDENTITY,
    drawClip: TRACK_RESOURCE_REFERENCE_IDENTITY,
    duplicateClipAt: CLIP_MUTATION_IDENTITY,
    moveClips: MANY_CLIP_PLACEMENTS_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const clipMutationIdempotenceByType = {
    addClip: false,
    duplicateClip: false,
    duplicateClipToNextBar: false,
    removeClip: false,
    moveClip: false,
    splitClip: false,
    renameClip: false,
    trimClipStart: false,
    trimClipEnd: false,
    nudgeClip: false,
    slipClipContent: false,
    drawClip: false,
    duplicateClipAt: false,
    moveClips: false,
} as const;
