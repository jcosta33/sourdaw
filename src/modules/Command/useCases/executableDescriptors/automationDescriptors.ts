import { SEND_LEVEL_LAW, TRACK_FADER_LAW, describeLevelLawDb } from '#/utils/audioLevelLaw';

import { SEND_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY } from './mixerRoutingDescriptors';
import {
    createParentTrackResourceReferenceIdentity,
    type ExecutableAppActionDescriptor,
    existingTrackTargetRules,
    TRACK_MUTATION_IDENTITY,
    trackTargetRules,
} from './sharedDescriptorParts';

const NON_DESTRUCTIVE_TRACK_RESOURCE_REFERENCE_IDENTITY = [
    {
        arguments: [{ argument: 'trackId' }],
        destructive: false,
        resourceFamily: 'track',
        resourceReferenceOnly: true,
    },
] as const;
const NON_DESTRUCTIVE_MANY_TRACKS_RESOURCE_REFERENCE_IDENTITY = [
    {
        arguments: [{ argument: 'trackIds', cardinality: 'many' }],
        destructive: false,
        resourceFamily: 'track',
        resourceReferenceOnly: true,
    },
] as const;
const AUTOMATED_SEND_MUTATION_IDENTITY = [
    {
        arguments: [{ argument: 'trackIds', cardinality: 'many' }, { argument: 'busId' }],
    },
    ...SEND_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
const AUTOMATED_TRACK_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'trackIds', cardinality: 'many' }] },
    ...NON_DESTRUCTIVE_MANY_TRACKS_RESOURCE_REFERENCE_IDENTITY,
] as const;
const AUTOMATION_LANE_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY = createParentTrackResourceReferenceIdentity([
    'automation-lane',
]);
const AUTOMATION_LANE_RESOURCE_REFERENCE_IDENTITY = [
    { arguments: [{ argument: 'laneId' }], resourceFamily: 'automation-lane', resourceReferenceOnly: true },
    ...AUTOMATION_LANE_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
const AUTOMATION_LANE_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'laneId' }] },
    ...AUTOMATION_LANE_RESOURCE_REFERENCE_IDENTITY,
] as const;
const AUTOMATION_LANE_CREATION_IDENTITY = [
    { arguments: [{ argument: 'trackId' }, { argument: 'parameterId' }] },
    ...NON_DESTRUCTIVE_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;

/** Automation-range command family. */
export const automationRangeDescriptors = [
    {
        actionType: 'automateSendRange',
        risk: 'authority-sensitive',
        description: 'Lower an exact set of existing sends by a relative dB amount inside one named section.',
        // Retired from provider offers: `automateParameterRange` draws this range. Kept executable so
        // stored batches, ledger entries and undo groups that name it still read, replay and undo.
        discoverability: 'hidden',
        intentPhrases: ['lower every vocal send', 'lower vocal sends', 'lower send', 'automate send'],
        targetRules: [
            {
                argument: 'trackIds',
                capability: 'routable-source',
                cardinality: 'many',
                dependsOn: 'busId',
                promptRole: 'source',
            },
            { argument: 'busId', capability: 'bus', promptRole: 'destination' },
        ],
        valueRules: [
            { argument: 'sectionName', kind: 'section-reference' },
            {
                argument: 'reductionDb',
                kind: 'number-if-present',
                requiredInPrompt: true,
            },
        ],
        parameters: {
            properties: {
                trackIds: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'Every exact existing source track named by the request',
                },
                busId: { type: 'string', description: 'Existing destination bus ID' },
                sectionName: { type: 'string', description: 'Existing arrangement section name' },
                reductionDb: {
                    type: 'number',
                    exclusiveMinimum: 0,
                    maximum: 60,
                    description: 'Positive number of decibels to lower the sends inside the section',
                },
            },
            required: ['trackIds', 'busId', 'sectionName', 'reductionDb'],
        },
    },
    {
        actionType: 'automateTrackGainRange',
        risk: 'authority-sensitive',
        description:
            'Lift each named bus by a bounded relative dB amount as gain automation inside one named arrangement section.',
        // Retired from provider offers: `automateParameterRange` draws this range. Kept executable so
        // stored batches, ledger entries and undo groups that name it still read, replay and undo.
        discoverability: 'hidden',
        intentPhrases: ['lift', 'gain lift'],
        targetRules: [
            {
                argument: 'trackIds',
                capability: 'routable-source',
                cardinality: 'many',
            },
        ],
        valueRules: [
            { argument: 'sectionName', kind: 'section-reference' },
            { argument: 'gainDb', kind: 'number-if-present', requiredInPrompt: true },
        ],
        parameters: {
            properties: {
                trackIds: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'The exact buses the request names',
                },
                sectionName: { type: 'string', description: 'Existing arrangement section name the request names' },
                gainDb: {
                    type: 'number',
                    exclusiveMinimum: 0,
                    maximum: 6,
                    description: 'Positive number of decibels the request states to lift the gain inside the section',
                },
            },
            required: ['trackIds', 'sectionName', 'gainDb'],
        },
    },
    {
        actionType: 'automateSendRanges',
        risk: 'authority-sensitive',
        description:
            'Ramp an exact set of sends to one bounded absolute dB level across the tail of exact arrangement sections.',
        // Retired from provider offers: `automateParameterRange` draws this range. Kept executable so
        // stored batches, ledger entries and undo groups that name it still read, replay and undo.
        discoverability: 'hidden',
        intentPhrases: ['automate them to', 'final four bars of every chorus'],
        targetRules: [
            {
                argument: 'trackIds',
                capability: 'routable-source',
                cardinality: 'many',
                dependsOn: 'busId',
                promptRole: 'source',
            },
            { argument: 'busId', capability: 'bus', promptRole: 'destination' },
        ],
        valueRules: [],
        parameters: {
            properties: {
                trackIds: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'Exact app-grounded source track IDs',
                },
                busId: { type: 'string', description: 'Earlier batch-local destination bus binding' },
                sectionIds: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'Every exact app-grounded chorus section ID',
                },
                tailBars: { type: 'number', minimum: 1, maximum: 16 },
                targetLevelDb: { type: 'number', minimum: -60, maximum: 0 },
            },
            required: ['trackIds', 'busId', 'sectionIds', 'tailBars', 'targetLevelDb'],
        },
    },
    {
        actionType: 'automateParameterRange',
        risk: 'bounded-reversible',
        description:
            "Hold one parameter of an existing track — its gain, its pan, the level of one of its sends, or an automatable parameter of a device on it — at a target across a section, a run of bars, or a span of beats, in either direction. The lane ramps in from the value it already draws at the range start and back out to the value it draws at the range end; outside the range it is unchanged, and the lane is created when the track has none. State the range once and the target exactly once: valueDb or deltaDb for gain and send levels, value in the lane's own units otherwise.",
        // `lift` and `gain lift` read the section gain lift the retired `automateTrackGainRange` drew;
        // the send phrases read the section send ride the retired `automateSendRange` drew.
        intentPhrases: [
            'dip',
            'duck',
            'automate',
            'lift',
            'gain lift',
            'lower every vocal send',
            'lower vocal sends',
            'lower send',
            'lower sends',
            'automate send',
        ],
        targetRules: existingTrackTargetRules,
        // A decibel target is the figure the request states, in the form it states it; a pan or
        // device target carries neither argument and is read as before.
        valueRules: [
            {
                argument: 'valueDb',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                levelForm: 'absolute-decibel',
            },
            {
                argument: 'deltaDb',
                kind: 'number-if-present',
                mayOmitWhenUnmentioned: true,
                levelForm: 'relative-decibel',
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing track ID' },
                parameterId: {
                    type: 'string',
                    description:
                        'Parameter to automate: "gain" or "pan" for the track itself, "send:<busId>" for the level of this track\'s existing send to that bus, or "<deviceId>:<parameterId>" for an automatable parameter of a device already on this track',
                },
                range: {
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
                },
                valueDb: {
                    type: 'number',
                    description: `Absolute level the range holds, gain and send targets only. Gain: ${describeLevelLawDb(TRACK_FADER_LAW)}. Send: ${describeLevelLawDb(SEND_LEVEL_LAW)}`,
                },
                deltaDb: {
                    type: 'number',
                    description:
                        'Change from the level the lane draws at the range start, in decibels (negative is quieter); gain and send targets only, and the result must stay within the same window as valueDb',
                },
                value: {
                    type: 'number',
                    description:
                        "Target in the lane's own units: pan runs from -1 (hard left) through 0 (center) to 1 (hard right); a device parameter uses its own unit and range",
                },
                rampIn: {
                    type: 'number',
                    minimum: 0,
                    description:
                        'Length in beats of the ramp from the range start into the target; a short ramp such as half a beat keeps a level change from clicking. Omit for an instant change',
                },
                rampOut: {
                    type: 'number',
                    minimum: 0,
                    description:
                        'Length in beats of the ramp from the target back to the range end; a short ramp keeps the change from clicking. Omit for an instant change. rampIn and rampOut together must fit in the range',
                },
            },
            required: ['trackId', 'parameterId', 'range'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

/** Automation lane and point command family. */
export const automationLaneDescriptors = [
    {
        actionType: 'addAutomationLane',
        risk: 'bounded-reversible',
        description:
            'Create an automation lane on an existing track for its gain, its pan, or an automatable parameter of a device in its chain.',
        intentPhrases: [
            'add automation lane',
            'create automation lane',
            'automate track gain',
            'automate track volume',
            'automate track pan',
            'automate track panning',
        ],
        targetRules: trackTargetRules,
        valueRules: [{ argument: 'parameterId', kind: 'string-literal' }],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing track ID' },
                parameterId: {
                    type: 'string',
                    description:
                        'Parameter to automate: "gain" or "pan" for the track itself, or "<deviceId>:<parameterId>" for a parameter of a device already on this track, joining that device\'s ID and the parameter\'s ID with a colon',
                },
                binding: {
                    type: 'string',
                    pattern: '^[a-z][a-z0-9-]{0,63}$',
                    description:
                        'Optional plan-local name. Later calls may target this newly created automation lane as $<binding>.',
                },
            },
            required: ['trackId', 'parameterId'],
        },
    },
    {
        actionType: 'addAutomationPoint',
        risk: 'bounded-reversible',
        description:
            'Add a value at an explicit beat on an existing track automation lane. Exactly one of valueDb, deltaDb, or value; the decibel forms are accepted only on a gain lane, whose minValueDb and maxValueDb state its window.',
        intentPhrases: ['add automation point', 'create automation point', 'set automation point'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [
            { argument: 'beat', kind: 'number-if-present', requiredInPrompt: true, connector: 'beat' },
            { argument: 'valueDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            {
                argument: 'value',
                kind: 'number-if-present',
                requiredInPrompt: true,
                scale: 'automation-lane-range',
                levelForm: 'linear',
            },
            {
                argument: 'curve',
                kind: 'enum-if-present',
                values: ['linear', 'step', 'exponential', 's-curve', 'stairs', 'smooth', 'bezier'],
            },
        ],
        parameters: {
            properties: {
                laneId: {
                    type: 'string',
                    description:
                        'Existing track automation lane ID, or $<binding> for a lane an earlier call in this plan creates',
                },
                beat: { type: 'number', description: 'Non-negative project beat' },
                valueDb: {
                    type: 'number',
                    description: `Absolute level, gain lanes only. Within the lane's own minValueDb and maxValueDb; ${describeLevelLawDb(TRACK_FADER_LAW)}`,
                },
                deltaDb: {
                    type: 'number',
                    description:
                        "Change relative to the level the gain lane already draws at this beat, in decibels (negative is quieter). Gain lanes only; the result must land within the lane's own minValueDb and maxValueDb",
                },
                value: {
                    type: 'number',
                    description: 'Value within the selected lane minValue and maxValue bounds',
                },
                curve: {
                    type: 'string',
                    enum: ['linear', 'step', 'exponential', 's-curve', 'stairs', 'smooth', 'bezier'],
                    description: 'Interpolation from this point to the next',
                },
            },
            required: ['laneId', 'beat'],
        },
    },
    {
        actionType: 'setAutomationLaneEnabled',
        risk: 'bounded-reversible',
        description: 'Enable or disable an existing track automation lane.',
        intentPhrases: [
            'enable automation lane',
            'enable automation',
            'disable automation lane',
            'disable automation',
            'turn automation on',
            'turn automation off',
        ],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [
            {
                argument: 'enabled',
                kind: 'boolean-intent',
                truePhrases: ['enable automation lane', 'enable automation', 'turn automation on'],
                falsePhrases: ['disable automation lane', 'disable automation', 'turn automation off'],
            },
        ],
        parameters: {
            properties: {
                laneId: { type: 'string', description: 'Existing track automation lane ID' },
                enabled: { type: 'boolean', description: 'true=enable, false=disable' },
            },
            required: ['laneId', 'enabled'],
        },
    },
    {
        actionType: 'setAutomationMode',
        risk: 'authority-sensitive',
        description: "Set an existing track's automation mode.",
        intentPhrases: [
            'set automation mode',
            'automation mode',
            'set to read',
            'set to write',
            'set to touch',
            'set to latch',
            'set to off',
            'turn automation mode off',
        ],
        targetRules: trackTargetRules,
        valueRules: [
            {
                argument: 'mode',
                kind: 'enum-if-present',
                values: ['read', 'write', 'touch', 'latch', 'off'],
                requiredInPrompt: true,
            },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing track ID' },
                mode: { type: 'string', enum: ['read', 'write', 'touch', 'latch', 'off'] },
            },
            required: ['trackId', 'mode'],
        },
    },
    {
        actionType: 'scaleAutomation',
        risk: 'broad-reversible',
        description: 'Scale values on one existing track automation lane.',
        intentPhrases: ['scale automation', 'multiply automation values', 'amplify automation'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'factor', kind: 'number-if-present', requiredInPrompt: true }],
        parameters: {
            properties: {
                laneId: { type: 'string', description: 'Existing track automation lane ID' },
                factor: { type: 'number', description: 'Greater than 0 and at most 16' },
            },
            required: ['laneId', 'factor'],
        },
    },
    {
        actionType: 'stretchAutomation',
        risk: 'broad-reversible',
        description: 'Stretch timing on one existing track automation lane.',
        intentPhrases: ['stretch automation', 'compress automation timing', 'expand automation timing'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'factor', kind: 'number-if-present', requiredInPrompt: true }],
        parameters: {
            properties: {
                laneId: { type: 'string', description: 'Existing track automation lane ID' },
                factor: { type: 'number', description: 'Greater than 0 and at most 16' },
            },
            required: ['laneId', 'factor'],
        },
    },
    {
        actionType: 'invertAutomation',
        risk: 'broad-reversible',
        description: 'Invert values across one existing track automation lane range.',
        intentPhrases: ['invert automation', 'flip automation values'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        parameters: {
            properties: { laneId: { type: 'string', description: 'Existing track automation lane ID' } },
            required: ['laneId'],
        },
    },
    {
        actionType: 'reverseAutomation',
        risk: 'broad-reversible',
        description: 'Reverse the timing of one existing track automation lane.',
        intentPhrases: ['reverse automation', 'reverse automation timing'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        parameters: {
            properties: { laneId: { type: 'string', description: 'Existing track automation lane ID' } },
            required: ['laneId'],
        },
    },
    {
        actionType: 'thinAutomation',
        risk: 'destructive-reversible',
        description: 'Reduce redundant points on one existing track automation lane.',
        intentPhrases: ['thin automation', 'simplify automation', 'reduce automation points'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'tolerance', kind: 'number-if-present', mayOmitWhenUnmentioned: true }],
        parameters: {
            properties: {
                laneId: { type: 'string', description: 'Existing track automation lane ID' },
                tolerance: { type: 'number', description: 'Optional positive tolerance within the lane value span' },
            },
            required: ['laneId'],
        },
    },
    {
        actionType: 'quantizeAutomation',
        risk: 'destructive-reversible',
        description: 'Snap point timing on one existing track automation lane to a beat grid.',
        intentPhrases: ['quantize automation', 'snap automation', 'quantize automation timing'],
        targetRules: [{ argument: 'laneId', capability: 'automation-lane' }],
        valueRules: [{ argument: 'gridSize', kind: 'number-if-present', requiredInPrompt: true }],
        parameters: {
            properties: {
                laneId: { type: 'string', description: 'Existing track automation lane ID' },
                gridSize: { type: 'number', description: 'Beat grid greater than 0 and at most 64' },
            },
            required: ['laneId', 'gridSize'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const automationMutationIdentityRulesByType = {
    automateSendRange: AUTOMATED_SEND_MUTATION_IDENTITY,
    automateTrackGainRange: AUTOMATED_TRACK_MUTATION_IDENTITY,
    automateSendRanges: AUTOMATED_SEND_MUTATION_IDENTITY,
    automateParameterRange: AUTOMATION_LANE_CREATION_IDENTITY,
    addAutomationLane: AUTOMATION_LANE_CREATION_IDENTITY,
    addAutomationPoint: AUTOMATION_LANE_RESOURCE_REFERENCE_IDENTITY,
    setAutomationLaneEnabled: AUTOMATION_LANE_MUTATION_IDENTITY,
    setAutomationMode: TRACK_MUTATION_IDENTITY,
    scaleAutomation: AUTOMATION_LANE_MUTATION_IDENTITY,
    stretchAutomation: AUTOMATION_LANE_MUTATION_IDENTITY,
    invertAutomation: AUTOMATION_LANE_MUTATION_IDENTITY,
    reverseAutomation: AUTOMATION_LANE_MUTATION_IDENTITY,
    thinAutomation: AUTOMATION_LANE_MUTATION_IDENTITY,
    quantizeAutomation: AUTOMATION_LANE_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const automationMutationIdempotenceByType = {
    automateSendRange: false,
    automateTrackGainRange: false,
    automateSendRanges: false,
    automateParameterRange: false,
    addAutomationLane: false,
    addAutomationPoint: false,
    setAutomationLaneEnabled: true,
    setAutomationMode: true,
    scaleAutomation: false,
    stretchAutomation: false,
    invertAutomation: false,
    reverseAutomation: false,
    thinAutomation: false,
    quantizeAutomation: false,
} as const;
