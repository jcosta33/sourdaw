import { type ExecutableAppActionDescriptor } from './sharedDescriptorParts';

const NO_MUTATION_IDENTITY = [] as const;
const YEAST_PROCESSOR_IDENTITY = [
    { arguments: [{ argument: 'deviceId' }, { argument: 'processorId' }], resourceFamily: 'yeast-processor' },
] as const;

/** Yeast MIDI effect edits address an exact rack and processor. */
export const yeastProcessorDescriptors = [
    {
        actionType: 'setYeastProcessorParam',
        risk: 'bounded-reversible',
        description: 'Set one parameter of one Yeast MIDI effect processor.',
        // Withheld until all rack targets, value guards, and provider admission are grounded.
        discoverability: 'withheld',
        intentPhrases: ['set yeast parameter', 'turn yeast knob', 'set midi effect parameter'],
        targetRules: [{ argument: 'deviceId', capability: 'device', allowBatchLocal: false }],
        parameters: {
            properties: {
                deviceId: { type: 'string', description: 'Existing Yeast device ID' },
                processorId: { type: 'string', description: 'Existing Yeast processor ID' },
                paramId: { type: 'string', description: 'Parameter name on that processor' },
                value: { type: 'number', description: 'New parameter value' },
            },
            required: ['deviceId', 'processorId', 'paramId', 'value'],
        },
    },
    {
        actionType: 'setYeastArpPattern',
        risk: 'bounded-reversible',
        description: "Replace one Yeast arpeggiator's custom step pattern.",
        // Withheld until #8481; see setYeastProcessorParam.
        discoverability: 'withheld',
        intentPhrases: ['set arp pattern', 'program arpeggiator steps', 'set arpeggiator pattern'],
        targetRules: [{ argument: 'deviceId', capability: 'device', allowBatchLocal: false }],
        parameters: {
            properties: {
                deviceId: { type: 'string', description: 'Existing Yeast device ID' },
                processorId: { type: 'string', description: 'Existing Yeast arpeggiator processor ID' },
                steps: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            active: { type: 'boolean' },
                            stepType: { type: 'string', enum: ['note', 'rest', 'tie', 'chord', 'random'] },
                            noteSelector: {
                                type: 'object',
                                properties: {
                                    type: {
                                        type: 'string',
                                        enum: ['next', 'previous', 'index', 'random', 'lowest', 'highest'],
                                    },
                                    index: { type: 'number' },
                                },
                                required: ['type'],
                            },
                            velocity: { type: 'number' },
                            velocityOverride: { type: 'boolean' },
                            gateMul: { type: 'number' },
                            octaveOffset: { type: 'number' },
                            semitoneOffset: { type: 'number' },
                            probability: { type: 'number' },
                            ratchet: { type: 'number' },
                        },
                        required: [
                            'active',
                            'stepType',
                            'noteSelector',
                            'velocity',
                            'velocityOverride',
                            'gateMul',
                            'octaveOffset',
                            'semitoneOffset',
                            'probability',
                            'ratchet',
                        ],
                    },
                    minItems: 1,
                    description: 'Full step list, one object per step',
                },
            },
            required: ['deviceId', 'processorId', 'steps'],
        },
    },
    {
        actionType: 'setYeastProcessorBypass',
        risk: 'bounded-reversible',
        description: 'Bypass or re-enable one Yeast MIDI effect processor.',
        // Withheld until #8481; see setYeastProcessorParam.
        discoverability: 'withheld',
        intentPhrases: ['bypass yeast processor', 'enable yeast processor', 'turn off midi effect'],
        targetRules: [{ argument: 'deviceId', capability: 'device', allowBatchLocal: false }],
        parameters: {
            properties: {
                deviceId: { type: 'string', description: 'Existing Yeast device ID' },
                processorId: { type: 'string', description: 'Existing Yeast processor ID' },
                bypassed: { type: 'boolean', description: 'true=bypass, false=enable' },
            },
            required: ['deviceId', 'processorId', 'bypassed'],
        },
    },
    {
        actionType: 'addYeastProcessor',
        risk: 'broad-reversible',
        description: 'Add one Yeast MIDI effect processor to the rack.',
        // Withheld until #8481; see setYeastProcessorParam.
        discoverability: 'withheld',
        intentPhrases: ['add yeast processor', 'add arpeggiator', 'add midi effect'],
        targetRules: [{ argument: 'deviceId', capability: 'device', allowBatchLocal: false }],
        parameters: {
            properties: {
                deviceId: { type: 'string', description: 'Existing Yeast device ID' },
                type: {
                    type: 'string',
                    enum: [
                        'arpeggiator',
                        'chord',
                        'chordMemory',
                        'scale',
                        'harmonizer',
                        'repeater',
                        'velocity',
                        'humanizer',
                        'filter',
                        'transposer',
                        'groove',
                        'ccGenerator',
                        'euclidean',
                        'markov',
                        'mutation',
                    ],
                    description: 'Processor kind from the Yeast catalog',
                },
                name: { type: 'string', description: 'Display name for the new processor' },
            },
            required: ['deviceId', 'type', 'name'],
        },
    },
    {
        actionType: 'removeYeastProcessor',
        risk: 'destructive-reversible',
        description: 'Remove one Yeast MIDI effect processor from the rack.',
        // Withheld until #8481; see setYeastProcessorParam.
        discoverability: 'withheld',
        intentPhrases: ['remove yeast processor', 'delete midi effect'],
        targetRules: [{ argument: 'deviceId', capability: 'device', allowBatchLocal: false }],
        parameters: {
            properties: {
                deviceId: { type: 'string', description: 'Existing Yeast device ID' },
                processorId: { type: 'string', description: 'Existing Yeast processor ID' },
            },
            required: ['deviceId', 'processorId'],
        },
    },
    {
        actionType: 'reorderYeastProcessor',
        risk: 'bounded-reversible',
        description: 'Move one Yeast MIDI effect processor to a new chain position.',
        // Withheld until #8481; see setYeastProcessorParam.
        discoverability: 'withheld',
        intentPhrases: ['reorder yeast processor', 'move midi effect'],
        targetRules: [{ argument: 'deviceId', capability: 'device', allowBatchLocal: false }],
        parameters: {
            properties: {
                deviceId: { type: 'string', description: 'Existing Yeast device ID' },
                processorId: { type: 'string', description: 'Existing Yeast processor ID' },
                toIndex: { type: 'integer', description: 'Zero-based chain position to move it to' },
            },
            required: ['deviceId', 'processorId', 'toIndex'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const yeastProcessorMutationIdentityRulesByType = {
    setYeastProcessorParam: [
        {
            arguments: [{ argument: 'deviceId' }, { argument: 'processorId' }, { argument: 'paramId' }],
            resourceFamily: 'yeast-processor',
        },
    ],
    setYeastArpPattern: YEAST_PROCESSOR_IDENTITY,
    setYeastProcessorBypass: YEAST_PROCESSOR_IDENTITY,
    addYeastProcessor: NO_MUTATION_IDENTITY,
    removeYeastProcessor: YEAST_PROCESSOR_IDENTITY,
    reorderYeastProcessor: YEAST_PROCESSOR_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const yeastProcessorMutationIdempotenceByType = {
    setYeastProcessorParam: true,
    setYeastArpPattern: true,
    setYeastProcessorBypass: true,
    addYeastProcessor: false,
    removeYeastProcessor: false,
    reorderYeastProcessor: false,
} as const;
