import { type ExecutableAppActionDescriptor, type ExecutableAppActionTimePhraseBinding } from './sharedDescriptorParts';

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

/**
 * The time phrases a range form names: a single bar, a run of bars or beats, or a section, "the last N bars
 * before" one included.
 */
const RANGE_TIME_PHRASES = [
    { argument: 'range', kinds: ['bar-position', 'bar-range', 'beat-range', 'section'] },
] as const satisfies readonly ExecutableAppActionTimePhraseBinding[];

/** A single-point edit lands at one bar or at a section's start. */
const SINGLE_POINT_TIME_PHRASES = [
    { argument: 'range', kinds: ['bar-position', 'section'] },
] as const satisfies readonly ExecutableAppActionTimePhraseBinding[];

/**
 * Global timeline edits move or rewrite content on every track, the tempo and meter maps, markers and
 * automation together. Each runs alone in its batch, because the exact restore it records is captured
 * from the state it actually moved.
 */
export const timelineEditDescriptors = [
    {
        actionType: 'deleteTime',
        risk: 'destructive-reversible',
        description:
            'Delete a range of time from the whole project: every track, marker, automation lane and tempo or meter change inside the range is removed and everything after it moves earlier by the range length. Clips on a locked clip or a frozen track refuse the edit.',
        intentPhrases: [
            'delete time',
            'delete the time',
            'delete bars',
            'delete the bars',
            'remove time',
            'remove the time',
            'ripple delete',
        ],
        targetRules: [],
        timePhrases: RANGE_TIME_PHRASES,
        figures: [],
        parameters: { properties: { range: RANGE_PARAMETER }, required: ['range'] },
    },
    {
        actionType: 'insertTime',
        risk: 'broad-reversible',
        description:
            'Insert empty bars into the whole project at a bar: everything from that bar on moves later by the inserted length, and tempo and meter in force there carry across the gap.',
        intentPhrases: ['insert time', 'insert bars', 'insert empty bars', 'insert space', 'insert silence'],
        targetRules: [],
        valueRules: [
            { argument: 'durationBars', kind: 'number-if-present', requiredInPrompt: true, unit: 'bar-count' },
        ],
        timePhrases: [...SINGLE_POINT_TIME_PHRASES, { argument: 'durationBars', kinds: ['bar-count'] }],
        figures: [],
        parameters: {
            properties: {
                range: {
                    ...RANGE_PARAMETER,
                    description:
                        'The one bar the gap opens at, as startBar equal to endBar, or a section whose start it opens at. Bars count from 1 through the project meter.',
                },
                durationBars: {
                    type: 'integer',
                    minimum: 1,
                    maximum: 256,
                    description: 'Whole bars to insert, counted in the meter in force at the insertion point',
                },
            },
            required: ['range', 'durationBars'],
        },
    },
    {
        actionType: 'duplicateTimeRange',
        risk: 'broad-reversible',
        description:
            'Duplicate a range of time across the whole project: the range is copied right after itself and everything after it moves later by the range length.',
        intentPhrases: [
            'duplicate time range',
            'duplicate bars',
            'duplicate the bars',
            'repeat bars',
            'repeat the bars',
        ],
        targetRules: [],
        timePhrases: RANGE_TIME_PHRASES,
        figures: [],
        parameters: { properties: { range: RANGE_PARAMETER }, required: ['range'] },
    },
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
        valueRules: [{ argument: 'numerator', denominatorArgument: 'denominator', kind: 'time-signature' }],
        timePhrases: SINGLE_POINT_TIME_PHRASES,
        figures: [{ arguments: ['numerator', 'denominator'], form: 'meter' }],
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
        timePhrases: SINGLE_POINT_TIME_PHRASES,
        figures: [],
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
] as const satisfies readonly ExecutableAppActionDescriptor[];

const PROJECT_MUTATION_IDENTITY = [{ arguments: [] }] as const;

export const timelineEditMutationIdentityRulesByType = {
    deleteTime: PROJECT_MUTATION_IDENTITY,
    insertTime: PROJECT_MUTATION_IDENTITY,
    duplicateTimeRange: PROJECT_MUTATION_IDENTITY,
    addTimeSignatureChange: PROJECT_MUTATION_IDENTITY,
    removeTimeSignatureChange: PROJECT_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const timelineEditMutationIdempotenceByType = {
    deleteTime: false,
    insertTime: false,
    duplicateTimeRange: false,
    addTimeSignatureChange: true,
    removeTimeSignatureChange: true,
} as const;
