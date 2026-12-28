import { type ExecutableAppActionDescriptor } from './sharedDescriptorParts';

/**
 * The one way a request names where a timeline edit lands: a section, the bars before a section, a
 * run of bars, or a run of beats. The application resolves it to beats through the musical range law,
 * so the provider never states a beat the request does not.
 */
const RANGE_PARAMETER = {
    type: 'object',
    additionalProperties: false,
    description:
        'Exactly one form: section (barsBefore: bars ending where it starts); startBar with endBar; or startBeat with endBeat. Bars count from 1 through the project meter.',
    properties: {
        section: {
            type: 'string',
            description:
                'Existing section name, optionally with an ordinal among sections of that name: "Chorus", "Chorus 2", "the second chorus", "the last verse"',
        },
        barsBefore: { type: 'integer', minimum: 1 },
        startBar: { type: 'integer', minimum: 1, description: 'First bar of the range' },
        endBar: { type: 'integer', minimum: 1, description: 'Last bar of the range, inclusive' },
        startBeat: { type: 'number', minimum: 0, description: 'Range start, in beats' },
        endBeat: { type: 'number', exclusiveMinimum: 0, description: 'Range end, in beats, exclusive' },
    },
} as const;

/** Meter changes and the time edits whose created identities are pinned at admission. */
export const timelineEditDescriptors = [
    {
        actionType: 'addTimeSignatureChange',
        risk: 'authority-sensitive',
        description:
            'Change the meter from one bar on, leaving the bars before it alone. The bar must open a bar line; a meter already in force there is refused.',
        intentPhrases: [
            'add time signature change',
            'add a time signature change',
            'add meter change',
            'add a meter change',
            'insert time signature change',
            'time signature change at',
            'meter change at',
        ],
        targetRules: [],
        parameters: {
            properties: {
                range: {
                    ...RANGE_PARAMETER,
                    description:
                        'The one bar the new meter starts at, as startBar equal to endBar, or a section whose start it starts at. Bars count from 1 through the project meter.',
                },
                numerator: { type: 'integer', minimum: 1, maximum: 32, description: 'Beats per bar' },
                denominator: { type: 'integer', enum: [2, 4, 8, 16], description: 'Beat unit' },
            },
            required: ['range', 'numerator', 'denominator'],
        },
    },
    {
        actionType: 'removeTimeSignatureChange',
        risk: 'authority-sensitive',
        description:
            'Remove the meter change that starts at a bar, so the previous meter runs on. The project time signature at the start is not a change and cannot be removed.',
        intentPhrases: [
            'remove time signature change',
            'remove the time signature change',
            'remove meter change',
            'remove the meter change',
            'delete time signature change',
            'delete the time signature change',
            'delete the meter change',
        ],
        targetRules: [],
        parameters: {
            properties: {
                range: {
                    ...RANGE_PARAMETER,
                    description:
                        'The one bar the meter change starts at, as startBar equal to endBar. Bars count from 1 through the project meter.',
                },
            },
            required: ['range'],
        },
    },
    {
        actionType: 'deleteTime',
        risk: 'authority-sensitive',
        description:
            'Delete a span of project time, closing the gap so everything after it moves earlier. Clip and MIDI content inside the span is shortened or discarded, and project timing is adjusted around the gap.',
        intentPhrases: [
            'delete time',
            'delete the time',
            'delete time range',
            'delete the time range',
            'remove time',
            'remove the time',
            'remove time range',
            'remove the time range',
            'cut time',
            'cut the time',
            'cut time range',
            'delete the time between',
            'remove the time between',
        ],
        targetRules: [],
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: { range: RANGE_PARAMETER },
            required: ['range'],
        },
    },
    {
        actionType: 'duplicateTimeRange',
        risk: 'authority-sensitive',
        description:
            'Duplicate a span of project time immediately after itself, so everything after it moves later by the span length. Clip and MIDI content in the span is copied into the new span.',
        intentPhrases: [
            'duplicate time',
            'duplicate the time',
            'duplicate time range',
            'duplicate the time range',
            'duplicate the time between',
            'copy time',
            'copy the time',
            'copy time range',
            'copy the time range',
            'repeat time',
            'repeat the time',
            'repeat time range',
            'repeat the time range',
        ],
        targetRules: [],
        materializedArgumentsValidation: 'owner-required',
        parameters: {
            properties: { range: RANGE_PARAMETER },
            required: ['range'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

const PROJECT_MUTATION_IDENTITY = [{ arguments: [] }] as const;

export const timelineEditMutationIdentityRulesByType = {
    addTimeSignatureChange: PROJECT_MUTATION_IDENTITY,
    removeTimeSignatureChange: PROJECT_MUTATION_IDENTITY,
    deleteTime: PROJECT_MUTATION_IDENTITY,
    duplicateTimeRange: PROJECT_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const timelineEditMutationIdempotenceByType = {
    addTimeSignatureChange: true,
    removeTimeSignatureChange: true,
    deleteTime: false,
    duplicateTimeRange: false,
} as const;
