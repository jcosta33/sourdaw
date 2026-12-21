import {
    FADER_GAIN_RANGE_DESCRIPTION,
    SEND_LEVEL_LAW,
    TRACK_FADER_LAW,
    VCA_LEVEL_LAW,
    describeLevelLawDb,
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

/** Mixer, device, send, output, sidechain and crossfade-style routing commands. */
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
        levelIntentPhrases: [
            'set master',
            'set the master',
            'lower master',
            'lower the master',
            'raise master',
            'raise the master',
            'turn up master',
            'turn up the master',
            'turn down master',
            'turn down the master',
            'turn master up',
            'turn the master up',
            'turn master down',
            'turn the master down',
            'bring up master',
            'bring up the master',
            'bring down master',
            'bring down the master',
            'bring master up',
            'bring the master up',
            'bring master down',
            'bring the master down',
            'master louder',
            'master quieter',
        ],
        targetRules: [],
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
        actionType: 'setVcaGain',
        risk: 'authority-sensitive',
        description: `Set an existing VCA group gain in decibels. Exactly one of gainDb, deltaDb, or gain. ${describeLevelLawDb(VCA_LEVEL_LAW)}.`,
        intentPhrases: [
            'set vca gain',
            'set the vca gain',
            'change vca gain',
            'set vca volume',
            'set the vca volume',
            'change vca volume',
        ],
        levelIntentPhrases: [],
        referencedLevelIntentPhrases: ['set {reference} gain to', 'set {reference} volume to'],
        targetRules: [{ argument: 'vcaGroupId', capability: 'vca-group' }],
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
                vcaGroupId: { type: 'string', description: 'Existing VCA group ID' },
                gainDb: { type: 'number', description: `Absolute VCA gain. ${describeLevelLawDb(VCA_LEVEL_LAW)}` },
                deltaDb: { type: 'number', description: 'Relative change in decibels from the current VCA gain.' },
                gain: { type: 'number', description: 'Deprecated linear gain from 0.0 to 2.0; prefer decibels.' },
            },
            required: ['vcaGroupId'],
        },
    },
    {
        actionType: 'createVcaGroup',
        risk: 'authority-sensitive',
        description: 'Create a named VCA group from one or more existing tracks.',
        intentPhrases: ['create vca group', 'add vca group'],
        targetRules: [
            {
                argument: 'trackIds',
                capability: 'vca-member-track',
                cardinality: 'many',
                promptRole: 'members',
            },
        ],
        valueRules: [
            {
                argument: 'name',
                kind: 'text-after-keyword-if-present',
                keywords: ['named', 'called'],
                requiredInPrompt: true,
            },
        ],
        parameters: {
            properties: {
                name: { type: 'string', description: 'Explicit new VCA group name' },
                trackIds: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'Existing non-master track IDs to place in the VCA group',
                },
            },
            required: ['name', 'trackIds'],
        },
    },
    {
        actionType: 'assignToVca',
        risk: 'authority-sensitive',
        description: 'Assign one existing non-master track to an existing VCA group.',
        intentPhrases: ['assign'],
        targetRules: [
            { argument: 'vcaGroupId', capability: 'vca-group', allowBatchLocal: false, promptRole: 'destination' },
            { argument: 'trackId', capability: 'vca-member-track', allowBatchLocal: false, promptRole: 'source' },
        ],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing non-master track ID' },
                vcaGroupId: { type: 'string', description: 'Existing VCA group ID' },
            },
            required: ['trackId', 'vcaGroupId'],
        },
    },
    {
        actionType: 'removeFromVca',
        risk: 'authority-sensitive',
        description: 'Remove one existing non-master track from its current VCA group.',
        intentPhrases: ['unassign'],
        targetRules: [{ argument: 'trackId', capability: 'vca-member-track', allowBatchLocal: false }],
        parameters: {
            properties: { trackId: { type: 'string', description: 'Existing assigned non-master track ID' } },
            required: ['trackId'],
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
                qualitativeDirection: 'device-parameter',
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
        directionalIntent: {
            carrierPhrases: ['turn', 'switch'],
            truePhrases: ['off'],
            falsePhrases: ['on'],
        },
        targetRules: [{ argument: 'deviceId', capability: 'device' }],
        valueRules: [
            {
                argument: 'bypassed',
                kind: 'boolean-intent',
                truePhrases: ['bypass', 'disable', 'turn off', 'switch off'],
                falsePhrases: ['enable', 're-enable', 'turn on', 'switch on'],
            },
        ],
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
            { argument: 'levelDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            { argument: 'level', kind: 'number-if-present', scale: 'unit-interval', levelForm: 'linear' },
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
        levelIntentPhrases: ['lower send to', 'raise send to'],
        targetRules: sendTargetRules,
        valueRules: [
            { argument: 'levelDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'absolute-decibel' },
            { argument: 'deltaDb', kind: 'number-if-present', requiredInPrompt: true, levelForm: 'relative-decibel' },
            { argument: 'level', kind: 'number-if-present', scale: 'unit-interval', levelForm: 'linear' },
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
    setVcaGain: [{ arguments: [{ argument: 'vcaGroupId' }] }],
    createVcaGroup: [{ arguments: [{ argument: 'trackIds', cardinality: 'many' }] }],
    assignToVca: TRACK_MUTATION_IDENTITY,
    removeFromVca: TRACK_MUTATION_IDENTITY,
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

/** Whether applying the same command twice leaves the state one application leaves. */
export const mixerRoutingMutationIdempotenceByType = {
    setMasterGain: true,
    setVcaGain: true,
    createVcaGroup: false,
    assignToVca: false,
    removeFromVca: false,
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
