import {
    describeLevelLawDb,
    FADER_GAIN_RANGE_DESCRIPTION,
    SEND_LEVEL_LAW,
    TRACK_FADER_LAW,
} from '#/utils/audioLevelLaw';

import {
    createParentTrackResourceReferenceIdentity,
    type ExecutableAppActionDescriptor,
    type ExecutableAppActionTargetRule,
    SINGLETON_MUTATION_IDENTITY,
    TRACK_MUTATION_IDENTITY,
    TRACK_RESOURCE_REFERENCE_IDENTITY,
} from './sharedDescriptorParts';

const sendTargetRules = [
    { argument: 'busId', capability: 'bus', promptRole: 'destination' },
    {
        argument: 'trackId',
        capability: 'routable-source',
        distinctFrom: 'busId',
        promptRole: 'source',
    },
] as const satisfies readonly ExecutableAppActionTargetRule[];
const sidechainRouteTargetRules = [
    { argument: 'targetTrackId', capability: 'routable-source', promptRole: 'destination' },
    {
        argument: 'sourceTrackId',
        capability: 'routable-source',
        distinctFrom: 'targetTrackId',
        promptRole: 'source',
    },
] as const satisfies readonly ExecutableAppActionTargetRule[];
const sidechainAddTargetRules = [
    ...sidechainRouteTargetRules,
    {
        argument: 'targetDeviceId',
        capability: 'sidechain-capable-device',
        dependsOn: 'targetTrackId',
        optional: true,
    },
] as const satisfies readonly ExecutableAppActionTargetRule[];
const DEVICE_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY = createParentTrackResourceReferenceIdentity(['device']);
export const SEND_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY = createParentTrackResourceReferenceIdentity([
    'routable-source',
    'bus',
]);
const SIDECHAIN_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY = createParentTrackResourceReferenceIdentity([
    'routable-source',
]);
const DEVICE_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'deviceId' }], resourceFamily: 'device' },
    ...DEVICE_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
const DEVICE_PARAMETER_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'deviceId' }, { argument: 'paramId' }] },
    ...DEVICE_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
const SEND_MUTATION_IDENTITY = [
    { arguments: [{ argument: 'trackId' }, { argument: 'busId' }], resourceFamily: 'send' },
    ...SEND_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
const TRACK_OUTPUT_MUTATION_IDENTITY = [
    ...TRACK_MUTATION_IDENTITY,
    {
        arguments: [{ argument: 'outputId' }],
        resourceFamily: 'track',
        resourceReferenceOnly: true,
    },
] as const;
const SIDECHAIN_ROUTE_RESOURCE_REFERENCE_IDENTITY = [
    {
        arguments: [{ argument: 'sourceTrackId' }, { argument: 'targetTrackId' }],
        resourceFamily: 'sidechain-route',
        resourceReferenceOnly: true,
    },
    ...SIDECHAIN_PARENT_TRACK_RESOURCE_REFERENCE_IDENTITY,
] as const;
const ADD_SIDECHAIN_ROUTE_MUTATION_IDENTITY = [
    {
        arguments: [{ argument: 'sourceTrackId' }, { argument: 'targetDeviceId' }],
        fallbackArguments: [{ argument: 'sourceTrackId' }, { argument: 'targetTrackId' }],
    },
    ...SIDECHAIN_ROUTE_RESOURCE_REFERENCE_IDENTITY,
] as const;
export const mixerRoutingDescriptors = [
    {
        actionType: 'setMasterGain',
        risk: 'authority-sensitive',
        description: `Set the master output volume in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(TRACK_FADER_LAW)}.`,
        intentPhrases: [
            'set master gain',
            'set the master gain',
            'change master gain',
            'set master volume',
            'set the master volume',
            'change master volume',
        ],
        targetRules: [],
        valueRules: [
            { argument: 'gainDb', kind: 'number-if-present', levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', levelForm: 'relative-decibel' },
            { argument: 'gain', kind: 'number-if-present' },
        ],
        parameters: {
            properties: {
                gainDb: { type: 'number', description: `Absolute level. ${describeLevelLawDb(TRACK_FADER_LAW)}` },
                deltaDb: {
                    type: 'number',
                    description: `Change relative to the master's current level, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(TRACK_FADER_LAW)}`,
                },
                gain: {
                    type: 'number',
                    description: `Deprecated linear amplitude; prefer gainDb (absolute dB) or deltaDb (relative dB). ${FADER_GAIN_RANGE_DESCRIPTION}`,
                },
            },
            required: [],
        },
    },
    {
        actionType: 'setTrackVca',
        risk: 'authority-sensitive',
        description:
            'Assign an existing non-master, non-VCA track to an existing VCA track, or pass null to unassign it.',
        intentPhrases: ['assign', 'unassign', 'set track vca', 'remove from vca'],
        targetRules: [
            {
                argument: 'vcaTrackId',
                capability: 'vca-group',
                optional: true,
                nullable: true,
                allowBatchLocal: true,
                promptRole: 'destination',
            },
            { argument: 'trackId', capability: 'vca-member-track', allowBatchLocal: true, promptRole: 'source' },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing non-master, non-VCA track ID' },
                vcaTrackId: {
                    type: ['string', 'null'],
                    description: 'Existing VCA track ID, or null to unassign from any VCA track',
                },
            },
            required: ['trackId', 'vcaTrackId'],
        },
    },
    {
        actionType: 'addDevice',
        risk: 'bounded-reversible',
        description: 'Insert a platform-available built-in device into a track device chain.',
        intentPhrases: ['add device', 'insert device', 'add plugin', 'insert plugin', 'add'],
        targetRules: [
            { argument: 'trackId', capability: 'device-host-track' },
            { argument: 'afterDeviceId', capability: 'device', dependsOn: 'trackId', optional: true },
        ],
        valueRules: [{ argument: 'deviceType', kind: 'string-literal' }],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing track ID that accepts devices' },
                deviceType: { type: 'string', description: 'Available built-in device ID or unique display name' },
                afterDeviceId: { type: 'string', description: 'Existing device ID after which to insert' },
            },
            required: ['trackId', 'deviceType'],
        },
    },
    {
        actionType: 'removeDevice',
        risk: 'destructive-reversible',
        description: 'Remove an existing device from its track device chain.',
        intentPhrases: ['remove device', 'delete device', 'remove plugin', 'delete plugin', 'remove', 'delete'],
        targetRules: [{ argument: 'deviceId', capability: 'device' }],
        parameters: {
            properties: { deviceId: { type: 'string', description: 'Existing device ID' } },
            required: ['deviceId'],
        },
    },
    {
        actionType: 'setDeviceParameter',
        risk: 'bounded-reversible',
        description:
            'Adjust one existing device parameter using its exact context device ID, parameter ID, native unit, and range (for example eq-mid-freq, comp-ratio, rev-mix, or comp-threshold).',
        intentPhrases: ['adjust', 'set', 'change', 'increase', 'decrease'],
        targetRules: [
            { argument: 'deviceId', capability: 'device' },
            {
                argument: 'paramId',
                capability: 'device-parameter',
                dependsOn: 'deviceId',
            },
        ],
        valueRules: [
            {
                argument: 'value',
                kind: 'number-if-present',
                descriptorUnitSource: { deviceIdArgument: 'deviceId', paramIdArgument: 'paramId' },
            },
        ],
        parameters: {
            properties: {
                deviceId: { type: 'string' },
                paramId: {
                    type: 'string',
                    description:
                        'Exact parameter ID from context (for example eq-mid-freq, comp-ratio, rev-mix, or comp-threshold)',
                },
                value: {
                    type: 'number',
                    description: 'Value in the exact native unit and range declared for that context parameter',
                },
            },
            required: ['deviceId', 'paramId', 'value'],
        },
    },
    {
        actionType: 'bypassDevice',
        risk: 'bounded-reversible',
        description: 'Bypass or re-enable an effect (keeps settings, just disables processing).',
        intentPhrases: ['bypass', 'enable', 'disable', 're-enable'],
        selectionPhrases: [
            'turn',
            'switch',
            'effect',
            'plugin',
            'reverb',
            'delay',
            'compressor',
            'equalizer',
            'distortion',
            'chorus',
        ],
        targetRules: [{ argument: 'deviceId', capability: 'device' }],
        parameters: {
            properties: { deviceId: { type: 'string' }, bypassed: { type: 'boolean' } },
            required: ['deviceId', 'bypassed'],
        },
    },
    {
        actionType: 'addSend',
        risk: 'authority-sensitive',
        description: `Route a copy of a track's signal to a bus (parallel processing). Exactly one of levelDb, deltaDb, or level. ${describeLevelLawDb(SEND_LEVEL_LAW)}.`,
        intentPhrases: ['add send', 'create send', 'send', 'sends from', 'feed into'],
        targetRules: sendTargetRules,
        valueRules: [
            { argument: 'levelDb', kind: 'number-if-present', levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', levelForm: 'relative-decibel' },
            { argument: 'level', kind: 'number-if-present' },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                busId: { type: 'string' },
                levelDb: { type: 'number', description: `Absolute send level. ${describeLevelLawDb(SEND_LEVEL_LAW)}` },
                deltaDb: {
                    type: 'number',
                    description: `Change measured from unity, in decibels (negative is quieter): a new send starts at 0 dB, the full copy of the tapped signal. The result must land within ${describeLevelLawDb(SEND_LEVEL_LAW)}`,
                },
                level: {
                    type: 'number',
                    description:
                        'Deprecated linear amplitude; prefer levelDb (absolute dB) or deltaDb (relative dB). Send level 0.0–1.0',
                },
                preFader: { type: 'boolean', description: 'False for a post-fader send; true for pre-fader' },
            },
            required: ['trackId', 'busId'],
        },
    },
    {
        actionType: 'setSend',
        risk: 'authority-sensitive',
        description: `Adjust the send level from a track to a bus. Exactly one of levelDb, deltaDb, or level. ${describeLevelLawDb(SEND_LEVEL_LAW)}.`,
        intentPhrases: ['adjust send', 'set send', 'change send'],
        targetRules: sendTargetRules,
        valueRules: [
            { argument: 'levelDb', kind: 'number-if-present', levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', levelForm: 'relative-decibel' },
            { argument: 'level', kind: 'number-if-present' },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                busId: { type: 'string' },
                levelDb: { type: 'number', description: `Absolute send level. ${describeLevelLawDb(SEND_LEVEL_LAW)}` },
                deltaDb: {
                    type: 'number',
                    description: `Change relative to the send's current level, in decibels (negative is quieter). The result must land within ${describeLevelLawDb(SEND_LEVEL_LAW)}`,
                },
                level: {
                    type: 'number',
                    description:
                        'Deprecated linear amplitude; prefer levelDb (absolute dB) or deltaDb (relative dB). Send level 0.0–1.0',
                },
            },
            required: ['trackId', 'busId'],
        },
    },
    {
        actionType: 'removeSend',
        risk: 'authority-sensitive',
        description: 'Remove a send from a track to a bus.',
        intentPhrases: ['remove send', 'delete send', 'disconnect send'],
        targetRules: sendTargetRules,
        parameters: {
            properties: { trackId: { type: 'string' }, busId: { type: 'string' } },
            required: ['trackId', 'busId'],
        },
    },
    {
        actionType: 'setTrackOutput',
        risk: 'authority-sensitive',
        description: "Route a track's output to a specific bus or master.",
        intentPhrases: ['route', 'set output', 'output'],
        targetRules: [
            { argument: 'outputId', capability: 'output', promptRole: 'destination' },
            { argument: 'trackId', capability: 'routable-source', distinctFrom: 'outputId', promptRole: 'source' },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string' },
                outputId: { type: 'string', description: 'Destination track/bus ID' },
            },
            required: ['trackId', 'outputId'],
        },
    },
    {
        actionType: 'addSidechainRoute',
        risk: 'authority-sensitive',
        description:
            'Route one source track into a supported sidechain compressor on a distinct target track; use targetDeviceId when an app-owned capability enumerates an exact device.',
        intentPhrases: ['add sidechain', 'create sidechain', 'route sidechain', 'sidechain'],
        targetRules: sidechainAddTargetRules,
        parameters: {
            properties: {
                sourceTrackId: { type: 'string', description: 'Existing routable trigger track ID' },
                targetTrackId: { type: 'string', description: 'Distinct routable destination track ID' },
                targetDeviceId: { type: 'string', description: 'Exact app-scoped sidechain-capable device ID' },
            },
            required: ['sourceTrackId', 'targetTrackId'],
        },
    },
    {
        actionType: 'removeSidechainRoute',
        risk: 'authority-sensitive',
        description: 'Remove the single existing sidechain route between two distinct tracks.',
        intentPhrases: ['remove sidechain', 'delete sidechain', 'disconnect sidechain'],
        targetRules: sidechainRouteTargetRules,
        parameters: {
            properties: {
                sourceTrackId: { type: 'string', description: 'Existing routable trigger track ID' },
                targetTrackId: { type: 'string', description: 'Distinct routable destination track ID' },
            },
            required: ['sourceTrackId', 'targetTrackId'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const mixerRoutingMutationIdentityRulesByType = {
    setMasterGain: SINGLETON_MUTATION_IDENTITY,
    setTrackVca: TRACK_MUTATION_IDENTITY,
    addDevice: TRACK_RESOURCE_REFERENCE_IDENTITY,
    removeDevice: DEVICE_MUTATION_IDENTITY,
    setDeviceParameter: DEVICE_PARAMETER_MUTATION_IDENTITY,
    bypassDevice: DEVICE_MUTATION_IDENTITY,
    addSend: SEND_MUTATION_IDENTITY,
    setSend: SEND_MUTATION_IDENTITY,
    removeSend: SEND_MUTATION_IDENTITY,
    setTrackOutput: TRACK_OUTPUT_MUTATION_IDENTITY,
    addSidechainRoute: ADD_SIDECHAIN_ROUTE_MUTATION_IDENTITY,
    removeSidechainRoute: SIDECHAIN_ROUTE_RESOURCE_REFERENCE_IDENTITY,
} as const;

export const mixerRoutingMutationIdempotenceByType = {
    setMasterGain: true,
    setTrackVca: true,
    addDevice: false,
    removeDevice: false,
    setDeviceParameter: true,
    bypassDevice: true,
    addSend: false,
    setSend: true,
    removeSend: false,
    setTrackOutput: true,
    addSidechainRoute: false,
    removeSidechainRoute: false,
} as const;
