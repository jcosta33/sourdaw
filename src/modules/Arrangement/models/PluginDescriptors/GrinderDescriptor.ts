/**
 * Grinder — amp simulator, cabinet, pedalboard, neural capture plugin descriptor.
 *
 * Parameter data is inlined here rather than imported from the Grinder
 * module. Models must not cross module boundaries; duplication is intentional.
 */

import { type DeviceParameter, type PluginDescriptor, type PluginParamDef } from '../DeviceParameterTypes';

import { applySingleDescriptorGuidance, descriptorGuidance } from './DescriptorGuidance';
import { GRINDER_PARAMETER_GUIDANCE } from './GrinderDescriptorGuidance';
import { effectGuidance } from './GuidanceProfiles';

const GRINDER_PARAMS: readonly PluginParamDef[] = [
    { id: 'inputGain', label: 'Input', min: -24, max: 24, default: 0, unit: 'dB', step: 0.5 },
    { id: 'inputImpedance', label: 'Impedance', min: 10, max: 10000, default: 1000, unit: 'kΩ', step: 10 },

    { id: 'gateThreshold', label: 'Gate', min: -80, max: 0, default: -60, unit: 'dB', step: 1 },
    // 2 ms / 120 ms, the times the gain stage and the detector use. This
    // descriptor is what a new instance sends to the engine: `addDevice` writes
    // every `param.value` through `updateDeviceParam`, while
    // `syncGrinderPatchToAudio` runs only on preset load and snapshot recall.
    // The descriptor's value is therefore the one that is heard, so it must
    // match the panel and the patch. Nothing is audible yet because
    // `gateEnabled` defaults false and is not advertised here at all.
    { id: 'gateAttack', label: 'Gate Atk', min: 0.1, max: 50, default: 2, unit: 'ms', scaling: 'log' },
    { id: 'gateRelease', label: 'Gate Rel', min: 5, max: 500, default: 120, unit: 'ms', scaling: 'log' },

    { id: 'gain', label: 'Gain', min: 0, max: 10, default: 5, unit: '', step: 0.1 },
    { id: 'channel', label: 'Channel', min: 0, max: 2, default: 1, unit: '', step: 1 },
    { id: 'bright', label: 'Bright', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'fat', label: 'Fat', min: 0, max: 1, default: 0, unit: '', step: 1 },

    { id: 'bass', label: 'Bass', min: 0, max: 10, default: 5, unit: '', step: 0.1 },
    { id: 'mid', label: 'Mid', min: 0, max: 10, default: 5, unit: '', step: 0.1 },
    { id: 'treble', label: 'Treble', min: 0, max: 10, default: 5, unit: '', step: 0.1 },
    { id: 'presence', label: 'Presence', min: 0, max: 10, default: 5, unit: '', step: 0.1 },
    { id: 'resonance', label: 'Resonance', min: 0, max: 10, default: 5, unit: '', step: 0.1 },

    { id: 'master', label: 'Master', min: 0, max: 10, default: 5, unit: '', step: 0.1 },
    { id: 'sagAmount', label: 'Sag', min: 0, max: 1, default: 0.4, unit: '', step: 0.01 },
    { id: 'sagRecovery', label: 'Sag Recovery', min: 10, max: 2000, default: 200, unit: 'ms', scaling: 'log' },
    { id: 'negFeedback', label: 'NFB', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'transformerDrive', label: 'Xfmr Drive', min: 0, max: 1, default: 0.3, unit: '', step: 0.01 },
    { id: 'transformerHysteresis', label: 'Hysteresis', min: 0, max: 1, default: 0.3, unit: '', step: 0.01 },
    { id: 'transformerLfSaturation', label: 'LF Sat', min: 0, max: 1, default: 0.3, unit: '', step: 0.01 },

    // No `step`. The builder below reuses `step` as a *type* oracle
    // (`step === 1 ? 'int' : 'float'`), and `int` is a write law, not a knob
    // increment. The engine clamps this control as a continuous value
    // (40.0 to 200.0 Hz), so it must stay `float`; `deriveStep` lands on 0.8
    // for a 160 Hz span, giving a readout that moves with sub-hertz precision
    // (80 → 80.7).
    { id: 'cabResonanceFreq', label: 'Cab Res', min: 40, max: 200, default: 80, unit: 'Hz', scaling: 'log' },
    { id: 'cabResonanceQ', label: 'Cab Q', min: 0.5, max: 10, default: 2, unit: '', step: 0.1 },
    { id: 'cabDamping', label: 'Damping', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'coneBreakup', label: 'Breakup', min: 0, max: 1, default: 0.3, unit: '', step: 0.01 },
    { id: 'backEmf', label: 'Back EMF', min: 0, max: 1, default: 0.2, unit: '', step: 0.01 },
    { id: 'micBlend', label: 'Mic Blend', min: 0, max: 1, default: 0, unit: '', step: 0.01 },
    { id: 'roomAmount', label: 'Room', min: 0, max: 1, default: 0.1, unit: '', step: 0.01 },

    { id: 'tubeBias', label: 'Tube Bias', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'tubeAge', label: 'Tube Age', min: 0, max: 1, default: 0, unit: '', step: 0.01 },
    { id: 'millerCapacitance', label: 'Miller Cap', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'gridConduction', label: 'Grid Cond', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'couplingCapCharge', label: 'Coupling Cap', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'powerAmpBias', label: 'PA Bias', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'engineMode', label: 'Engine Mode', min: 0, max: 2, default: 0, unit: '', step: 1 },
    { id: 'neuralMix', label: 'Neural Mix', min: 0, max: 1, default: 1, unit: '', step: 0.01 },
    { id: 'neuralCpuBudget', label: 'CPU Budget', min: 0, max: 2, default: 1, unit: '', step: 1 },

    { id: 'outputGain', label: 'Output', min: -24, max: 24, default: 0, unit: 'dB', step: 0.5 },
    { id: 'outputMix', label: 'Mix', min: 0, max: 1, default: 1, unit: '', step: 0.01 },
    { id: 'cleanBlend', label: 'Clean Blend', min: 0, max: 1, default: 0, unit: '', step: 0.01 },
    { id: 'limiterThreshold', label: 'Limiter', min: -12, max: 0, default: -0.3, unit: 'dB', step: 0.1 },
];

const GRINDER_AUTOMATION_UNAVAILABLE_REASONS: Partial<Record<string, string>> = {
    channel:
        'Changing Grinder Channel can change preamp oversampling depth and processing latency. Sourdaw cannot align this automation yet.',
    engineMode:
        'Changing Grinder Engine Mode can bypass circuit stages and change processing latency. Sourdaw cannot align this automation yet.',
};

const GRINDER_DESCRIPTOR_DATA: PluginDescriptor = {
    id: 'grinder',
    name: 'Grinder',
    vendor: 'Sourdaw',
    format: 'builtin',
    category: 'effect',
    hasCustomUI: true,
    // The panel projects these coordinates and resting switch/choice/pedal
    // defaults from DEFAULT_PATCH until the first edit. The engine runs each
    // pedal chain in these implicit positions when an order key is absent, so
    // a first write of any undeclared key can undo back to its absence.
    undeclaredParameterDefaults: {
        inputMode: 0,
        gateEnabled: 0,
        ampModel: 1,
        toneStackType: 1,
        brightCap: 0,
        powerTubeType: 1,
        rectifierType: 0,
        cabType: 2,
        cabIrSlot: 0,
        cabEnabled: 1,
        cabOpenBack: 0,
        routingMode: 0,
        limiterEnabled: 1,
        mic1Enabled: 1,
        mic1PositionX: 0.3,
        mic1PositionY: 0.1,
        mic1Distance: 0.2,
        mic1Gain: 0,
        mic2Enabled: 0,
        mic2PositionX: 0.6,
        mic2PositionY: 0.1,
        mic2Distance: 0.2,
        mic2Gain: 0,
        neuralEnabled: 0,
        neuralPlacement: 0,
        neuralTier: 0,
        neuralModelMode: 0,
        neuralModelSlot: 0,
        neuralCustomTier: 0,
        neuralCustomInputDrive: 1,
        neuralCustomAsymmetry: 0,
        neuralCustomOutputTrim: 1,
        neuralCustomContourMix: 0.18,
        neuralCustomLstmBias: 0,
        neuralCustomModelDigest0: -1,
        neuralCustomModelDigest1: -1,
        neuralCustomModelDigest2: -1,
        neuralCustomModelDigest3: -1,
        neuralCustomConvWeight0_0: 0.1,
        neuralCustomConvWeight0_1: 0.8,
        neuralCustomConvWeight0_2: 0.1,
        neuralCustomConvWeight1_0: 0.1,
        neuralCustomConvWeight1_1: 0.8,
        neuralCustomConvWeight1_2: 0.1,
        neuralCustomConvWeight2_0: 0.1,
        neuralCustomConvWeight2_1: 0.8,
        neuralCustomConvWeight2_2: 0.1,
        neuralCustomConvWeight3_0: 0.1,
        neuralCustomConvWeight3_1: 0.8,
        neuralCustomConvWeight3_2: 0.1,
        neuralCustomConvWeight4_0: 0.1,
        neuralCustomConvWeight4_1: 0.8,
        neuralCustomConvWeight4_2: 0.1,
        neuralCustomConvWeight5_0: 0.1,
        neuralCustomConvWeight5_1: 0.8,
        neuralCustomConvWeight5_2: 0.1,
        neuralCustomConvWeight6_0: 0.1,
        neuralCustomConvWeight6_1: 0.8,
        neuralCustomConvWeight6_2: 0.1,
        neuralCustomConvWeight7_0: 0.1,
        neuralCustomConvWeight7_1: 0.8,
        neuralCustomConvWeight7_2: 0.1,
        neuralCustomConvWeight8_0: 0.1,
        neuralCustomConvWeight8_1: 0.8,
        neuralCustomConvWeight8_2: 0.1,
        neuralCustomConvWeight9_0: 0.1,
        neuralCustomConvWeight9_1: 0.8,
        neuralCustomConvWeight9_2: 0.1,
        preCompressorEnabled: 0,
        preCompressorThreshold: -24,
        preCompressorRatio: 3,
        preCompressorAttack: 16,
        preCompressorRelease: 220,
        preOverdriveEnabled: 0,
        preOverdriveDrive: 2.8,
        preOverdriveTone: 5.2,
        preOverdriveLevel: 5.4,
        preDistortionEnabled: 0,
        preDistortionDrive: 5.2,
        preDistortionTone: 4.4,
        preDistortionLevel: 7.2,
        preFuzzEnabled: 0,
        preFuzzFuzz: 6.8,
        preFuzzTone: 4.8,
        preFuzzLevel: 6.4,
        postCompressorEnabled: 0,
        postCompressorThreshold: -24,
        postCompressorRatio: 3,
        postCompressorAttack: 16,
        postCompressorRelease: 220,
        postOverdriveEnabled: 0,
        postOverdriveDrive: 2.8,
        postOverdriveTone: 5.2,
        postOverdriveLevel: 5.4,
        postDistortionEnabled: 0,
        postDistortionDrive: 5.2,
        postDistortionTone: 4.4,
        postDistortionLevel: 7.2,
        postFuzzEnabled: 0,
        postFuzzFuzz: 6.8,
        postFuzzTone: 4.8,
        postFuzzLevel: 6.4,
        preCompressorOrder: 0,
        preOverdriveOrder: 1,
        preDistortionOrder: 2,
        preFuzzOrder: 3,
        postCompressorOrder: 0,
        postOverdriveOrder: 1,
        postDistortionOrder: 2,
        postFuzzOrder: 3,
    },
    parameters: GRINDER_PARAMS.map((param) => {
        const automationUnavailableReason = GRINDER_AUTOMATION_UNAVAILABLE_REASONS[param.id];
        const parameter: DeviceParameter = {
            id: param.id,
            deviceId: 'grinder',
            name: param.label,
            type: param.step === 1 ? 'int' : 'float',
            value: param.default,
            defaultValue: param.default,
            minValue: param.min,
            maxValue: param.max,
            unit: param.unit,
            scaling: param.scaling,
            automatable: !automationUnavailableReason,
            hasAutomation: false,
        };
        if (automationUnavailableReason) {
            parameter.automationUnavailableReason = automationUnavailableReason;
        }
        return parameter;
    }),
};

export const GRINDER_DESCRIPTOR = applySingleDescriptorGuidance(
    GRINDER_DESCRIPTOR_DATA,
    descriptorGuidance(
        'grinder',
        effectGuidance(
            'Build an amp and cabinet signal path from input staging through gain, tone, and output controls.',
            ['Set input and output gain conservatively before increasing amp drive.'],
            ['Amp, cabinet, pedal, and capture choices interact with input impedance and output staging.'],
            ['High gain can amplify noise, create harshness, and overload later processing.'],
            {
                availability: 'unavailable',
                reason: 'Grinder declares no automatic loudness matching across amp and cabinet choices.',
            }
        ),
        // No fallback: every parameter is authored explicitly.
        undefined,
        GRINDER_PARAMETER_GUIDANCE
    )
);
