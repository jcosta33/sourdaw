import { getMarkerColorNames } from '#/utils/markerColorPalette';

import { type ExecutableAppActionDescriptor, NO_MUTATION_IDENTITY } from './sharedDescriptorParts';

const MARKER_COLOR_NAMES = getMarkerColorNames();

const MARKER_REFERENCE_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'beat' }, { argument: 'name' }], resourceFamily: 'marker' },
] as const;
const SECTION_REFERENCE_MUTATION_IDENTITY = [
    {
        arguments: [{ argument: 'startBeat' }, { argument: 'endBeat' }, { argument: 'name' }],
        resourceFamily: 'section',
    },
] as const;

/** Marker and section commands. */
export const markerSectionDescriptors = [
    {
        actionType: 'addMarker',
        risk: 'bounded-reversible',
        description: 'Add a named arrangement marker at a specific nonnegative beat.',
        intentPhrases: [
            'add marker',
            'add a marker',
            'create marker',
            'create a marker',
            'place marker',
            'place a marker',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'marker-beat' },
            { argument: 'name', kind: 'marker-name' },
        ],
        parameters: {
            properties: {
                beat: { type: 'number', minimum: 0, description: 'Marker beat position (bar 1 = beat 0)' },
                name: { type: 'string', description: 'Explicit marker label' },
            },
            required: ['beat', 'name'],
        },
    },
    {
        actionType: 'removeMarker',
        risk: 'destructive-reversible',
        description: 'Delete one existing arrangement marker identified by its exact beat and label.',
        intentPhrases: ['remove marker', 'remove the marker', 'delete marker', 'delete the marker'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'marker-beat' },
            { argument: 'name', kind: 'marker-reference' },
        ],
        parameters: {
            properties: {
                beat: { type: 'number', minimum: 0, description: 'Exact beat of the existing marker' },
                name: { type: 'string', description: 'Exact visible marker label' },
            },
            required: ['beat', 'name'],
        },
    },
    {
        actionType: 'setMarkerColor',
        risk: 'bounded-reversible',
        description: 'Set one existing arrangement marker to a named palette color.',
        intentPhrases: ['set marker color', 'set the marker color', 'change marker color', 'recolor marker'],
        targetRules: [],
        valueRules: [
            { argument: 'beat', kind: 'marker-beat' },
            { argument: 'name', kind: 'marker-reference' },
            { argument: 'color', kind: 'marker-color', values: MARKER_COLOR_NAMES },
        ],
        parameters: {
            properties: {
                beat: { type: 'number', minimum: 0, description: 'Exact beat of the existing marker' },
                name: { type: 'string', description: 'Exact visible marker label' },
                color: { type: 'string', enum: MARKER_COLOR_NAMES, description: 'Named marker palette color' },
            },
            required: ['beat', 'name', 'color'],
        },
    },
    {
        actionType: 'addSection',
        risk: 'bounded-reversible',
        description: 'Add a named arrangement section spanning one explicit beat range.',
        intentPhrases: ['add section', 'add a section', 'create section', 'create a section'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'section-start-beat' },
            { argument: 'endBeat', kind: 'section-end-beat' },
            { argument: 'name', kind: 'section-name' },
        ],
        parameters: {
            properties: {
                startBeat: { type: 'number', minimum: 0, description: 'Section start beat' },
                endBeat: { type: 'number', minimum: 0, description: 'Section end beat, strictly after startBeat' },
                name: { type: 'string', description: 'Explicit section label' },
            },
            required: ['startBeat', 'endBeat', 'name'],
        },
    },
    {
        actionType: 'removeSection',
        risk: 'destructive-reversible',
        description: 'Delete one existing arrangement section identified by its exact range and label.',
        intentPhrases: ['remove section', 'remove the section', 'delete section', 'delete the section'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'section-start-beat' },
            { argument: 'endBeat', kind: 'section-end-beat' },
            { argument: 'name', kind: 'section-reference' },
        ],
        parameters: {
            properties: {
                startBeat: { type: 'number', minimum: 0, description: 'Exact section start beat' },
                endBeat: { type: 'number', minimum: 0, description: 'Exact section end beat' },
                name: { type: 'string', description: 'Exact visible section label' },
            },
            required: ['startBeat', 'endBeat', 'name'],
        },
    },
    {
        actionType: 'renameSection',
        risk: 'bounded-reversible',
        description: 'Rename one existing arrangement section identified by its exact range and current label.',
        intentPhrases: ['rename section', 'rename the section'],
        targetRules: [],
        valueRules: [
            { argument: 'startBeat', kind: 'section-start-beat' },
            { argument: 'endBeat', kind: 'section-end-beat' },
            { argument: 'name', kind: 'section-reference' },
            { argument: 'newName', kind: 'section-new-name' },
        ],
        parameters: {
            properties: {
                startBeat: { type: 'number', minimum: 0, description: 'Exact section start beat' },
                endBeat: { type: 'number', minimum: 0, description: 'Exact section end beat' },
                name: { type: 'string', description: 'Exact current section label' },
                newName: { type: 'string', description: 'Explicit replacement section label' },
            },
            required: ['startBeat', 'endBeat', 'name', 'newName'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const markerSectionMutationIdentityRulesByType = {
    addMarker: NO_MUTATION_IDENTITY,
    removeMarker: MARKER_REFERENCE_MUTATION_IDENTITY,
    setMarkerColor: MARKER_REFERENCE_MUTATION_IDENTITY,
    addSection: NO_MUTATION_IDENTITY,
    removeSection: SECTION_REFERENCE_MUTATION_IDENTITY,
    renameSection: SECTION_REFERENCE_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const markerSectionMutationIdempotenceByType = {
    addMarker: false,
    removeMarker: false,
    setMarkerColor: true,
    addSection: false,
    removeSection: false,
    renameSection: false,
} as const;
