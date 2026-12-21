import {
    type ExecutableAppActionDescriptor,
    NO_MUTATION_IDENTITY,
    SINGLETON_MUTATION_IDENTITY,
    TRACK_MUTATION_IDENTITY,
} from './sharedDescriptorParts';

/** Non-musical project setup and composition commands. */
export const projectSetupDescriptors = [
    {
        actionType: 'importStemSet',
        risk: 'broad-reversible',
        description:
            'Classify one exact application-selected stem set for application-owned tempo alignment, naming, grouping, and starting mix.',
        intentPhrases: ['import stems and create a starting mix'],
        targetRules: [],
        valueRules: [],
        parameters: {
            properties: {
                selectionId: { type: 'string', description: 'Exact application-owned selected-file set ID' },
                groupName: { type: 'string', minLength: 1, maxLength: 80 },
                stems: {
                    type: 'array',
                    minItems: 2,
                    maxItems: 32,
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            stemId: { type: 'string' },
                            role: {
                                type: 'string',
                                enum: [
                                    'kick',
                                    'snare',
                                    'hi-hat',
                                    'tom',
                                    'percussion',
                                    'bass',
                                    'guitar-left',
                                    'guitar-right',
                                    'keys',
                                    'synth',
                                    'lead-vocal',
                                    'backing-vocal',
                                    'fx',
                                    'other',
                                ],
                            },
                        },
                        required: ['stemId', 'role'],
                    },
                },
            },
            required: ['selectionId', 'groupName', 'stems'],
        },
    },
    {
        actionType: 'addTrack',
        risk: 'bounded-reversible',
        description: 'Create a new track in the session.',
        intentPhrases: [
            'add track',
            'create track',
            'add new track',
            'create new track',
            'add audio track',
            'create audio track',
            'add an audio track',
            'create an audio track',
            'add midi track',
            'create midi track',
            'add a midi track',
            'create a midi track',
            'add folder track',
            'create folder track',
            'add a folder track',
            'create a folder track',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'name', kind: 'text-after-keyword-if-present', keywords: ['named', 'called'] },
            { argument: 'kind', kind: 'enum-if-present', values: ['audio', 'midi', 'folder'] },
        ],
        parameters: {
            properties: {
                name: {
                    type: 'string',
                    description:
                        'Display name (e.g. "Kick", "Vocals", "Synth Pad"). Omit it to name the track by its kind and the next free number.',
                },
                kind: { type: 'string', enum: ['audio', 'midi', 'folder'], description: 'Track type' },
                binding: {
                    type: 'string',
                    pattern: '^[a-z][a-z0-9-]{0,63}$',
                    description:
                        'Optional plan-local name. Later calls may target this newly created track as $<binding>.',
                },
            },
            required: ['kind'],
        },
    },
    {
        actionType: 'createBus',
        risk: 'bounded-reversible',
        description: 'Create a new bus track in the session.',
        intentPhrases: [
            'add bus',
            'create bus',
            'add a bus',
            'create a bus',
            'add bus track',
            'create bus track',
            'add a bus track',
            'create a bus track',
            'add a new bus',
            'create a new bus',
            'make a bus',
            'make a new bus',
            'set up a bus',
            'set up a new bus',
        ],
        targetRules: [],
        valueRules: [{ argument: 'name', kind: 'text-after-keyword-if-present', keywords: ['named', 'called'] }],
        parameters: {
            properties: {
                name: { type: 'string', description: 'Display name for the new bus track' },
                binding: {
                    type: 'string',
                    pattern: '^[a-z][a-z0-9-]{0,63}$',
                    description:
                        'Optional plan-local name. Later calls may target this newly created bus as $<binding>.',
                },
            },
            required: ['name'],
        },
    },
    {
        actionType: 'removeTrack',
        risk: 'destructive-reversible',
        description: 'Delete a track and its project-owned contents.',
        intentPhrases: ['delete track', 'remove track', 'delete', 'remove'],
        targetRules: [{ argument: 'trackId', capability: 'removable-track' }],
        parameters: {
            properties: { trackId: { type: 'string', description: 'Existing non-master track ID' } },
            required: ['trackId'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

/** Production-brief command. */
export const projectBriefDescriptors = [
    {
        actionType: 'setProductionBrief',
        risk: 'authority-sensitive',
        description:
            "Replace the project's production brief with the next revision the application composed from a request.",
        // Only `brief.compile` reaches it: the application composes the whole brief, so no provider
        // ever names this command or its arguments.
        discoverability: 'hidden',
        intentPhrases: [],
        targetRules: [],
        parameters: {
            properties: {
                expectedRevision: { type: 'integer', minimum: 0 },
                brief: { type: 'object' },
            },
            required: ['expectedRevision', 'brief'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

/** Adjustment-layer placement command. */
export const projectAdjustmentDescriptors = [
    {
        actionType: 'addAdjustmentRegion',
        risk: 'bounded-reversible',
        description:
            'Add one app-grounded section region to an existing adjustment layer without changing its processing settings.',
        intentPhrases: ['copy the bass processing', 'copy bass processing'],
        targetRules: [{ argument: 'layerId', capability: 'adjustment-layer' }],
        valueRules: [],
        parameters: {
            properties: {
                layerId: { type: 'string', description: 'Exact app-grounded adjustment-layer ID' },
                startBeat: { type: 'number', minimum: 0 },
                endBeat: { type: 'number', exclusiveMinimum: 0 },
                blend: { type: 'number', minimum: 0, maximum: 1 },
                fadeInBeats: { type: 'number', minimum: 0 },
                fadeOutBeats: { type: 'number', minimum: 0 },
            },
            required: ['layerId', 'startBeat', 'endBeat', 'blend', 'fadeInBeats', 'fadeOutBeats'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

/** Render command for project sections. */
export const projectRenderDescriptors = [
    {
        actionType: 'renderProjectSections',
        risk: 'external-effect',
        description: 'Render exact arrangement sections to owner-local audio objects after project commit.',
        intentPhrases: ['render each chorus', 'render chorus', 'render section'],
        targetRules: [],
        valueRules: [],
        parameters: {
            properties: {
                sectionIds: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'Every exact app-grounded arrangement section ID to render',
                },
            },
            required: ['sectionIds'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const projectMutationIdentityRulesByType = {
    importStemSet: NO_MUTATION_IDENTITY,
    addTrack: NO_MUTATION_IDENTITY,
    createBus: NO_MUTATION_IDENTITY,
    removeTrack: TRACK_MUTATION_IDENTITY,
    setProductionBrief: SINGLETON_MUTATION_IDENTITY,
    addAdjustmentRegion: NO_MUTATION_IDENTITY,
    renderProjectSections: NO_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const projectMutationIdempotenceByType = {
    importStemSet: false,
    addTrack: false,
    createBus: false,
    removeTrack: false,
    setProductionBrief: false,
    addAdjustmentRegion: false,
    renderProjectSections: false,
} as const;
