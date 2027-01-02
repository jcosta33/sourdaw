import { afterEach, describe, expect, it } from 'vitest';

import { commandDeviceVersionsPort } from '#/modules/Command/useCases';

import { getPluginById } from '../../models/DeviceParameter';
import { getStableContractFingerprint } from '../../models/GetStableContractFingerprint';
import { trackStore } from '../../stores/trackStore';
import { createTrack } from '../createTrack';
import { getBuiltinPlugins } from '../getBuiltinPlugins';
import { getDeviceContractVersionForCommand } from '../getDeviceContractVersionForCommand';
import { getDeviceTypesForCommandDeviceIds } from '../getDeviceTypesForCommandDeviceIds';

// PR #4476 adds owner guidance to these existing synth-family descriptors. Guidance is
// intentionally part of the command contract fingerprint so stale approvals refresh
// instead of replaying against older planner-facing semantics.
const SYNTH_FAMILY_GUIDANCE_VERSION_BUMPS: Readonly<Record<string, string>> = {
    'builtin-synth': 'descriptor-v1:4a83d904',
    'builtin-synth-mellotron': 'descriptor-v1:f9e1a882',
    'builtin-synth-strings': 'descriptor-v1:62519c0a',
    'builtin-synth-808bass': 'descriptor-v1:d8ad3517',
    'builtin-synth-brass': 'descriptor-v1:e0b5d9cb',
};

// The display name is part of the descriptor fingerprint, so giving the Faust
// De-esser, LUFS meter and widener names distinct from their builtins' bumps these.
const FAUST_RENAME_VERSION_BUMPS: Readonly<Record<string, string>> = {
    'faust-lufs-meter': 'descriptor-v1:6b8d7980',
    // The widener's rename and its Steep Mono Bass switch (ADR 0068, issue 7693) both feed this one version.
    'faust-stereo-widener': 'descriptor-v1:a10cc8ca',
    // The de-esser's rename and its Listen switch (#10213) both feed this one version.
    'faust-de-esser': 'descriptor-v1:f41b85ce',
};

// Grinder command replay depends on Channel and Engine Mode automation admission
// and the undeclared defaults used to undo a first edit of microphone positions,
// pedal chain order, switches, choices, and pedal parameters back to absence.
const GRINDER_CONTRACT_VERSION_BUMP: Readonly<Record<string, string>> = {
    grinder: 'descriptor-v1:2b4469f7',
};

// Spring guidance and retiring inert breakdown depth both change Bacteria’s
// command contract fingerprint, just like the synth-family guidance above.
const INTENTIONAL_DESCRIPTOR_VERSION_BUMPS: Readonly<Record<string, string>> = {
    ...SYNTH_FAMILY_GUIDANCE_VERSION_BUMPS,
    ...FAUST_RENAME_VERSION_BUMPS,
    ...GRINDER_CONTRACT_VERSION_BUMP,
    // Proof Lookahead is unavailable for latency-changing automation, and its
    // non-declared patch controls declare absent-field defaults for undo.
    proof: 'descriptor-v1:5c26cdb4',
    // Gluten Lookahead is unavailable for latency-changing automation.
    gluten: 'descriptor-v1:03cf88ff',
    // Bacteria records its immutable Linear crossover revision at creation, and
    // the value each panel control and drive curve holds before it is first saved.
    // Its guidance says what the custom distortion mode plays.
    bacteria: 'descriptor-v1:ae5340a3',
    // Crust True Peak and Lookahead are unavailable for latency-changing automation,
    // and its panel switches and choices declare absent-field defaults for undo.
    crust: 'descriptor-v1:13e524fc',
    // The compressor declares its Auto Makeup switch (ADR 0064).
    'builtin-compressor': 'descriptor-v1:e1a4ea97',
    // The limiter declares its Auto Makeup switch (ADR 0066).
    'builtin-limiter': 'descriptor-v1:29b3d345',
    // Scoring guidance declares pitch analysis and clarifies reference tone and dry output mute.
    'native-scoring': 'descriptor-v1:52d4d0f1',
    // The stereo widener declares its Steep Mono Bass switch (ADR 0067).
    'builtin-stereo-widener': 'descriptor-v1:79aea814',
    // Fermenter model 5 (SEM) uses Q damping (1/Q) rather than 2 - value, and Grain
    // Density reads in grains per second as "/s".
    fermenter: 'descriptor-v1:c53c6646',
    // FM routing declares its four choices and preserves fractional selection.
    'faust-fm-synth': 'descriptor-v1:57b679d9',
    // #8748 documents the electric piano's 0.45 per-voice headroom scale in ELECTRIC_PIANO_GUIDANCE.
    'faust-rhodes': 'descriptor-v1:0a8866b4',
    // #11098 updates Minimoog Lead guidance to describe its bounded resonance ceiling below self-oscillation.
    'faust-minimoog-lead': 'descriptor-v1:5bbe15cf',
    // #11418 updates Physical Model String guidance to describe per-second T60 damping, body cutoff, and soft-limiting.
    'faust-physical-model-string': 'descriptor-v1:b3b25ed8',
    // The gain utility declares its Invert Phase switch (#10213).
    'faust-gain-utility': 'descriptor-v1:b5810593',
    // Levain declares absent-field defaults for its 8 performance knobs for undo.
    levain: 'descriptor-v1:81b95368',
};

const BASELINE_DESCRIPTOR_VERSION_PINS: Readonly<Record<string, string>> = {
    'builtin-eq': 'descriptor-v1:63102173',
    'builtin-compressor': 'descriptor-v1:432b6464',
    'builtin-reverb': 'descriptor-v1:17ea53ba',
    'builtin-delay': 'descriptor-v1:1eecdfbd',
    'builtin-gain': 'descriptor-v1:90d45036',
    'builtin-sidechain-compressor': 'descriptor-v1:48c2eed9',
    'builtin-chorus': 'descriptor-v1:36195797',
    'builtin-phaser': 'descriptor-v1:c07911d0',
    'builtin-distortion': 'descriptor-v1:abecffde',
    'builtin-limiter': 'descriptor-v1:caf1f542',
    'builtin-flanger': 'descriptor-v1:6fa90097',
    'builtin-tremolo': 'descriptor-v1:cfbd51d9',
    'builtin-bitcrusher': 'descriptor-v1:462ac96a',
    'builtin-filter': 'descriptor-v1:1b87356b',
    'builtin-autopan': 'descriptor-v1:f01a4a0f',
    'builtin-convolution-reverb': 'descriptor-v1:5b9a4630',
    'builtin-stereo-widener': 'descriptor-v1:af373b3b',
    'builtin-deesser': 'descriptor-v1:07639674',
    'builtin-lufs-meter': 'descriptor-v1:76e76f72',
    'builtin-synth': 'descriptor-v1:614f201f',
    // The drum kit, its four machine variants, the Faust instruments, Toaster,
    // Levain, Crumbs and Grand Boule carry owner-authored parameter guidance
    // (#4370 AC-001), which is part of the descriptor fingerprint.
    // The drum kit and its variants declare a dB level that every route reads,
    // and no longer declare the unitless gain nothing read (#4991).
    'builtin-drum-kit': 'descriptor-v1:86a6a248',
    'dutch-oven': 'descriptor-v1:697d31a3',
    'native-scoring': 'descriptor-v1:6236c1eb',
    'faust-zita-rev1-reverb': 'descriptor-v1:8fe5016c',
    'faust-1176-compressor': 'descriptor-v1:5b2d5282',
    'faust-multiband-compressor': 'descriptor-v1:f7e38327',
    'faust-pro-parametric-eq': 'descriptor-v1:660c3122',
    'faust-tape-delay': 'descriptor-v1:8a578bc0',
    'faust-brick-wall-limiter': 'descriptor-v1:feea1aba',
    'faust-spring-reverb': 'descriptor-v1:c22c48df',
    'faust-noise-gate': 'descriptor-v1:bbab4ffb',
    'faust-gain-utility': 'descriptor-v1:ddd04de5',
    'faust-lufs-meter': 'descriptor-v1:ba1eba2e',
    'faust-stereo-widener': 'descriptor-v1:369c6f01',
    'faust-de-esser': 'descriptor-v1:01925fec',
    'faust-rhodes': 'descriptor-v1:419b06d4',
    'faust-fm-synth': 'descriptor-v1:a198b63c',
    // Supersaw Unison declares the gain control note velocity writes (#4991).
    'faust-supersaw-unison': 'descriptor-v1:521524c5',
    // The remaining shipped Faust instrument families declare their compiled controls (#9746).
    'faust-minimoog-lead': 'descriptor-v1:c240ec9f',
    'faust-acid-bass-303': 'descriptor-v1:aeddec63',
    'faust-morphing-synth': 'descriptor-v1:45c50e0d',
    'faust-additive-synth': 'descriptor-v1:ac575af5',
    'faust-physical-model-string': 'descriptor-v1:a7a4cb77',
    'builtin-synth-mellotron': 'descriptor-v1:71cf9d31',
    'builtin-synth-strings': 'descriptor-v1:11f074db',
    'builtin-synth-808bass': 'descriptor-v1:274a35d6',
    'builtin-synth-brass': 'descriptor-v1:5dbc0228',
    'builtin-drum-machine-808': 'descriptor-v1:b7189ef7',
    'builtin-drum-machine-analog': 'descriptor-v1:069a35f9',
    'builtin-drum-machine-electronic': 'descriptor-v1:44ead9c3',
    'builtin-drum-machine-acoustic': 'descriptor-v1:59ccde2a',
    // Fermenter carries owner-authored parameter guidance (#4370 AC-001),
    // which is part of the descriptor fingerprint.
    fermenter: 'descriptor-v1:1101b100',
    toaster: 'descriptor-v1:4badfeb2',
    // The standalone shaper's two owner-guided gains enter the command registry together.
    'transient-shaper': 'descriptor-v1:f506c7b5',
    // Levain records that ensembleTiming spreads fresh attacks (#4991).
    levain: 'descriptor-v1:4cd5b078',
    // Gluten, Bacteria and Grinder carry owner-authored parameter guidance
    // (#4370 AC-001), which is part of the descriptor fingerprint.
    // Gluten records that lookahead detects ahead of the delay on every
    // topology (#4958), not only Diode.
    gluten: 'descriptor-v1:d40becfe',
    // Bacteria no longer advertises inert breakdown depth; stored values remain intact.
    bacteria: 'descriptor-v1:38e15328',
    grinder: 'descriptor-v1:8aec6249',
    proof: 'descriptor-v1:0f484ceb',
    // Yeast undeclares its four arpeggiator parameters (#4650): the rack's
    // arpeggiator never read them, so they move to per-processor commands.
    yeast: 'descriptor-v1:f319bc9b',
    // Crust's channel-link guidance restates the limiter's linked-target rule
    // (#4742): link_transient carries the catch of a one-sided peak,
    // link_release the recovery.
    crust: 'descriptor-v1:51804822',
    'builtin-crumbs': 'descriptor-v1:8b634140',
    'grand-boule': 'descriptor-v1:893a5e52',
    knead: 'descriptor-v1:f8e350da',
};

describe('getDeviceContractVersionForCommand', () => {
    afterEach(() => {
        trackStore.set(null);
    });

    it('derives a stable semantic version from the live built-in descriptor', () => {
        const first = getDeviceContractVersionForCommand('builtin-compressor');
        const second = getDeviceContractVersionForCommand('builtin-compressor');

        expect(first).toMatch(/^descriptor-v1:[0-9a-f]{8}$/);
        expect(second).toBe(first);
        expect(getDeviceContractVersionForCommand('missing-device')).toBeUndefined();
    });

    it('captures a version when a command device-id sweep names a faust instrument', () => {
        // The production wiring bootstrap installs: the Arrangement device-type
        // resolver plus this module's descriptor resolver. A template or preset
        // chain holds faust-rhodes devices, so a setDeviceParameter command
        // whose arguments name one must capture its contract version rather
        // than throw "Device version is unavailable".
        const track = createTrack({
            id: 'track-keys',
            initialAlternativeId: 'alternative-keys',
            kind: 'midi',
            name: 'Keys',
        });
        track.devices = [
            {
                bypassed: false,
                id: 'device-rhodes',
                name: 'Warm Rhodes',
                parameterValues: {},
                type: 'faust-rhodes',
            },
        ];
        trackStore.set({ selectedTrackId: null, tracks: [track] });
        commandDeviceVersionsPort.setDeviceTypeResolver(getDeviceTypesForCommandDeviceIds);
        commandDeviceVersionsPort.setResolver(getDeviceContractVersionForCommand);

        expect(
            commandDeviceVersionsPort.capture({
                argumentsValue: { deviceId: 'device-rhodes', paramId: 'brightness', value: 0.3 },
                operation: 'setDeviceParameter',
            })
        ).toEqual({ 'faust-rhodes': expect.stringMatching(/^descriptor-v1:[0-9a-f]{8}$/) });
    });

    it('resolves the faust instrument types shipped by presets and templates', () => {
        for (const deviceType of [
            'faust-rhodes',
            'faust-fm-synth',
            'faust-supersaw-unison',
            'faust-minimoog-lead',
            'faust-acid-bass-303',
            'faust-morphing-synth',
            'faust-additive-synth',
            'faust-physical-model-string',
        ]) {
            const descriptor = getPluginById(deviceType);
            if (!descriptor) {
                throw new Error(`Expected a plugin descriptor for ${deviceType}`);
            }
            expect(getDeviceContractVersionForCommand(deviceType)).toBe(
                `descriptor-v1:${getStableContractFingerprint(descriptor)}`
            );
            expect(getDeviceContractVersionForCommand(deviceType)).toMatch(/^descriptor-v1:[0-9a-f]{8}$/);
        }
    });

    it.each([
        ['faust-minimoog-lead', 'glide', 0.1],
        ['faust-acid-bass-303', 'lfo_rate', 4],
        ['faust-morphing-synth', 'morph', 0.4],
        ['faust-additive-synth', 'rolloff', 2],
        ['faust-physical-model-string', 'damping', 0.4],
    ])('captures a version when a %s inspector edit names its device', (deviceType, paramId, value) => {
        const track = createTrack({
            id: 'track-lead',
            initialAlternativeId: 'alternative-lead',
            kind: 'midi',
            name: 'Lead',
        });
        track.devices = [
            {
                bypassed: false,
                id: 'device-under-test',
                name: 'Instrument',
                parameterValues: {},
                type: deviceType,
            },
        ];
        trackStore.set({ selectedTrackId: null, tracks: [track] });
        commandDeviceVersionsPort.setDeviceTypeResolver(getDeviceTypesForCommandDeviceIds);
        commandDeviceVersionsPort.setResolver(getDeviceContractVersionForCommand);

        expect(
            commandDeviceVersionsPort.capture({
                argumentsValue: { deviceId: 'device-under-test', paramId, value },
                operation: 'setDeviceParameter',
            })
        ).toEqual({ [deviceType]: expect.stringMatching(/^descriptor-v1:[0-9a-f]{8}$/) });
    });

    it('pins the full descriptor registry and limits version changes to approved guidance updates', () => {
        const descriptorIds = [...new Set(getBuiltinPlugins().map((plugin) => plugin.id))].sort();
        expect(Object.keys(BASELINE_DESCRIPTOR_VERSION_PINS).sort()).toEqual(descriptorIds);

        const changedFromBaseline = descriptorIds.filter(
            (deviceType) =>
                getDeviceContractVersionForCommand(deviceType) !== BASELINE_DESCRIPTOR_VERSION_PINS[deviceType]
        );
        expect(changedFromBaseline).toEqual(Object.keys(INTENTIONAL_DESCRIPTOR_VERSION_BUMPS).sort());

        for (const deviceType of descriptorIds) {
            const expectedVersion =
                INTENTIONAL_DESCRIPTOR_VERSION_BUMPS[deviceType] ?? BASELINE_DESCRIPTOR_VERSION_PINS[deviceType];
            expect(getDeviceContractVersionForCommand(deviceType), deviceType).toBe(expectedVersion);
        }
    });

    it('records synth-family guidance as the intentional descriptor-version bump', () => {
        for (const [deviceType, current] of Object.entries(SYNTH_FAMILY_GUIDANCE_VERSION_BUMPS)) {
            const descriptor = getPluginById(deviceType);
            if (!descriptor?.guidance) {
                throw new Error(`Expected synth-family guidance in the authoritative descriptor for ${deviceType}`);
            }

            const beforeGuidance = BASELINE_DESCRIPTOR_VERSION_PINS[deviceType];
            expect(beforeGuidance, deviceType).toMatch(/^descriptor-v1:[0-9a-f]{8}$/);
            expect(current, deviceType).toBe(`descriptor-v1:${getStableContractFingerprint(descriptor)}`);
            expect(getDeviceContractVersionForCommand(deviceType), deviceType).toBe(current);
            expect(current, deviceType).not.toBe(beforeGuidance);
        }
    });

    it('versions the canonical Knead device without inventing device-owned parameters', () => {
        const descriptor = getPluginById('knead');

        expect(descriptor).toMatchObject({
            id: 'knead',
            name: 'Knead',
            format: 'builtin',
            category: 'effect',
            hasCustomUI: false,
            platform: 'both',
            parameters: [],
        });
        expect(getDeviceContractVersionForCommand('knead')).toMatch(/^descriptor-v1:[0-9a-f]{8}$/);
    });

    it('keeps command replay stable when only descriptor character tags change', () => {
        const descriptor = getPluginById('builtin-distortion');
        if (!descriptor) {
            throw new Error('Expected the distortion descriptor');
        }
        const originalCharacterTags = descriptor.characterTags;
        const before = getDeviceContractVersionForCommand(descriptor.id);

        try {
            descriptor.characterTags = ['tube'];

            expect(getDeviceContractVersionForCommand(descriptor.id)).toBe(before);
        } finally {
            descriptor.characterTags = originalCharacterTags;
        }
    });

    it('keeps command replay stable when only the descriptor effect family changes', () => {
        const descriptor = getPluginById('builtin-distortion');
        if (!descriptor) {
            throw new Error('Expected the distortion descriptor');
        }
        const originalEffectFamily = descriptor.effectFamily;
        const before = getDeviceContractVersionForCommand(descriptor.id);

        try {
            descriptor.effectFamily = 'reverb';

            expect(getDeviceContractVersionForCommand(descriptor.id)).toBe(before);
        } finally {
            descriptor.effectFamily = originalEffectFamily;
        }
    });

    it('includes Arrangement-owned guidance in the descriptor fingerprint', () => {
        const descriptor = getPluginById('builtin-compressor');
        if (!descriptor?.guidance) {
            throw new Error('Expected compressor guidance in the authoritative descriptor');
        }

        const originalGuidance = descriptor.guidance;
        const before = getDeviceContractVersionForCommand(descriptor.id);

        try {
            descriptor.guidance = {
                ...descriptor.guidance,
                usage: 'Mutant guidance that must change the descriptor contract.',
            };

            expect(getDeviceContractVersionForCommand(descriptor.id)).not.toBe(before);
        } finally {
            descriptor.guidance = originalGuidance;
        }
    });

    it('includes Arrangement-owned domain capability identity in the descriptor fingerprint', () => {
        const descriptor = getPluginById('builtin-compressor');
        if (!descriptor?.capabilities) {
            throw new Error('Expected compressor domain capabilities in the authoritative descriptor');
        }

        const originalCapabilities = descriptor.capabilities;
        const before = getDeviceContractVersionForCommand(descriptor.id);

        try {
            descriptor.capabilities = {
                ...descriptor.capabilities,
                audioProcessing: {
                    availability: 'unavailable' as const,
                    reason: 'Mutant capability that must change the descriptor contract.',
                },
            };

            expect(getDeviceContractVersionForCommand(descriptor.id)).not.toBe(before);
        } finally {
            descriptor.capabilities = originalCapabilities;
        }
    });

    it('includes Arrangement-owned parameter identity in the descriptor fingerprint', () => {
        const descriptor = getPluginById('builtin-compressor');
        const firstParameter = descriptor?.parameters[0];
        if (!descriptor || !firstParameter) {
            throw new Error('Expected a compressor parameter in the authoritative descriptor');
        }
        const originalParameters = descriptor.parameters;
        const before = getDeviceContractVersionForCommand(descriptor.id);

        try {
            descriptor.parameters = [
                { ...firstParameter, defaultValue: firstParameter.defaultValue + 1 },
                ...descriptor.parameters.slice(1),
            ];

            expect(getDeviceContractVersionForCommand(descriptor.id)).not.toBe(before);
        } finally {
            descriptor.parameters = originalParameters;
        }
    });
});
