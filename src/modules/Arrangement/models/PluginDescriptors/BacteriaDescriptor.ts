/**
 * Bacteria — creative multi-effects framework plugin descriptor.
 * Registers Bacteria as an effect that can be added to any track.
 *
 * Parameter data is inlined here rather than imported. Models must not cross
 * module boundaries; duplication is intentional.
 */

import {
    BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION,
    BACTERIA_LINEAR_CROSSOVER_REVISION_KEY,
} from '#/utils/bacteriaParameterReplay';

import { type DeviceParameter, type PluginDescriptor, type PluginParamDef } from '../DeviceParameterTypes';

import { BACTERIA_BANDS_PARAMETER_GUIDANCE } from './BacteriaDescriptorGuidanceBands';
import { BACTERIA_EFFECTS_PARAMETER_GUIDANCE } from './BacteriaDescriptorGuidanceEffects';
import { BACTERIA_MODULATION_PARAMETER_GUIDANCE } from './BacteriaDescriptorGuidanceModulation';
import { applySingleDescriptorGuidance, descriptorGuidance } from './DescriptorGuidance';
import { effectGuidance } from './GuidanceProfiles';

const BACTERIA_PARAMS: readonly PluginParamDef[] = [
    { id: 'mix', label: 'Mix', min: 0, max: 1, default: 1, unit: '', step: 0.01 },
    { id: 'inputGain', label: 'Input', min: -24, max: 24, default: 0, unit: 'dB', step: 0.5 },
    { id: 'outputGain', label: 'Output', min: -24, max: 24, default: 0, unit: 'dB', step: 0.5 },

    { id: 'globalRouting', label: 'Routing', min: 0, max: 2, default: 0, unit: '', step: 1 },

    { id: 'bandCount', label: 'Bands', min: 1, max: 6, default: 1, unit: '', step: 1 },
    // The crossover corners carry no `step`. The descriptor builder reuses
    // `step` as a *type* oracle (`step === 1 ? 'int' : 'float'`), and `int` is a
    // write law: only the integers in the range are legal. These are continuous
    // `f32`, and a 1 Hz grid on a logarithmic 20 Hz..20 kHz control is 84 cents
    // at the bottom. The knob takes its step from `deriveStep`, and a log control
    // overrides that to 0.001 of normalized travel, so nothing about the UI
    // depends on the declaration.
    { id: 'crossoverFreq1', label: 'XOver 1', min: 20, max: 20000, default: 200, unit: 'Hz', scaling: 'log' },
    { id: 'crossoverFreq2', label: 'XOver 2', min: 20, max: 20000, default: 800, unit: 'Hz', scaling: 'log' },
    { id: 'crossoverFreq3', label: 'XOver 3', min: 20, max: 20000, default: 2500, unit: 'Hz', scaling: 'log' },
    { id: 'crossoverFreq4', label: 'XOver 4', min: 20, max: 20000, default: 6000, unit: 'Hz', scaling: 'log' },
    { id: 'crossoverFreq5', label: 'XOver 5', min: 20, max: 20000, default: 12000, unit: 'Hz', scaling: 'log' },
    { id: 'crossoverSlope', label: 'Slope', min: 0, max: 3, default: 1, unit: '', step: 1 },
    { id: 'crossoverMode', label: 'XOver Mode', min: 0, max: 1, default: 0, unit: '', step: 1 },

    { id: 'distortionMode', label: 'Dist Mode', min: 0, max: 8, default: 0, unit: '', step: 1 },
    { id: 'drive', label: 'Drive', min: 0, max: 100, default: 25, unit: '%', step: 1 },
    { id: 'asymmetry', label: 'Asymmetry', min: -1, max: 1, default: 0, unit: '', step: 0.01 },
    { id: 'foldbackThreshold', label: 'Fold Thresh', min: 0.1, max: 1, default: 0.7, unit: '', step: 0.01 },
    { id: 'bitDepth', label: 'Bit Depth', min: 1, max: 24, default: 16, unit: 'bit', step: 1 },
    { id: 'sampleRateReduce', label: 'SR Reduce', min: 1, max: 64, default: 1, unit: 'x', step: 1 },

    { id: 'filterMode', label: 'Filter Mode', min: 0, max: 5, default: 0, unit: '', step: 1 },
    // No `step`: the engine treats this as continuous
    // (`self.cutoff = value.clamp(20.0, 20000.0)`).
    { id: 'filterCutoff', label: 'Cutoff', min: 20, max: 20000, default: 8000, unit: 'Hz', scaling: 'log' },
    { id: 'filterResonance', label: 'Resonance', min: 0, max: 1, default: 0.3, unit: '', step: 0.01 },
    { id: 'filterEnvAmount', label: 'Env Amount', min: -1, max: 1, default: 0, unit: '', step: 0.01 },

    { id: 'chorusRate', label: 'Chorus Rate', min: 0.01, max: 20, default: 1.5, unit: 'Hz', scaling: 'log' },
    { id: 'chorusDepth', label: 'Chorus Depth', min: 0, max: 1, default: 0.4, unit: '', step: 0.01 },
    { id: 'chorusFeedback', label: 'Chorus FB', min: -1, max: 1, default: 0.2, unit: '', step: 0.01 },
    { id: 'chorusMix', label: 'Chorus Mix', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'phaserRate', label: 'Phaser Rate', min: 0.01, max: 10, default: 0.5, unit: 'Hz', scaling: 'log' },
    { id: 'phaserDepth', label: 'Phaser Depth', min: 0, max: 1, default: 0.7, unit: '', step: 0.01 },
    { id: 'phaserFeedback', label: 'Phaser FB', min: -1, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'phaserMix', label: 'Phaser Mix', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    // No `step`: the engine holds this as
    // `self.grain_size_ms = value.clamp(1.0, 500.0)`, and a 1 ms grid at the
    // 10 ms end of a log control is a tenth of the setting.
    { id: 'grainSize', label: 'Grain Size', min: 10, max: 500, default: 80, unit: 'ms', scaling: 'log' },
    { id: 'grainDensity', label: 'Density', min: 1, max: 100, default: 15, unit: 'g/s', step: 1 },
    { id: 'grainPosOffset', label: 'Position', min: 0, max: 2000, default: 100, unit: 'ms', step: 1 },
    { id: 'grainPitch', label: 'Grain Pitch', min: -24, max: 24, default: 0, unit: 'st', step: 0.1 },
    { id: 'grainMix', label: 'Grain Mix', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'spectralBlur', label: 'Spec Blur', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'spectralMix', label: 'Spec Mix', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'freqShiftHz', label: 'Freq Shift', min: -1000, max: 1000, default: 0, unit: 'Hz', step: 0.1 },
    { id: 'freqShiftMix', label: 'Shift Mix', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'lofiAmount', label: 'Lo-Fi', min: 0, max: 100, default: 0, unit: '%', step: 1 },
    { id: 'codecArtifact', label: 'Codec', min: 0, max: 1, default: 0, unit: '', step: 0.01 },

    { id: 'convolutionMix', label: 'Body Mix', min: 0, max: 1, default: 0.3, unit: '', step: 0.01 },
    { id: 'convolutionSeparation', label: 'Separation', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'macro1', label: 'Macro 1', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'macro2', label: 'Macro 2', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'macro3', label: 'Macro 3', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'macro4', label: 'Macro 4', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'macro5', label: 'Macro 5', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'macro6', label: 'Macro 6', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'macro7', label: 'Macro 7', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'macro8', label: 'Macro 8', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },

    { id: 'lfo1Rate', label: 'LFO 1 Rate', min: 0.01, max: 40, default: 2, unit: 'Hz', scaling: 'log' },
    { id: 'lfo1Shape', label: 'LFO 1 Shape', min: 0, max: 4, default: 0, unit: '', step: 1 },
    { id: 'lfo1Amount', label: 'LFO 1 Amt', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'lfo2Rate', label: 'LFO 2 Rate', min: 0.01, max: 40, default: 0.5, unit: 'Hz', scaling: 'log' },
    { id: 'lfo2Shape', label: 'LFO 2 Shape', min: 0, max: 4, default: 1, unit: '', step: 1 },
    { id: 'lfo2Amount', label: 'LFO 2 Amt', min: 0, max: 1, default: 0.5, unit: '', step: 0.01 },
    { id: 'envFollowerAttack', label: 'Env Atk', min: 0.1, max: 100, default: 5, unit: 'ms', scaling: 'log' },
    { id: 'envFollowerRelease', label: 'Env Rel', min: 1, max: 2000, default: 200, unit: 'ms', scaling: 'log' },

    // The id is `gain` because that is what every other layer already calls it:
    // `BacteriaBand.gain`, the BandStrip knob, the bridge's `bandN_gain` engine
    // key, and `BandChain::set_param`'s `"gain"` arm.
    // Bare, like every other per-band entry here (`drive`, `filterCutoff`, …):
    // the engine broadcasts an unprefixed name to all bands, while the panel
    // addresses one band through the `bandN_` prefix.
    { id: 'gain', label: 'Band Gain', min: -24, max: 24, default: 0, unit: 'dB', step: 0.5 },
];

/**
 * What each band's panel controls hold before they are first saved. The panel
 * writes them as `bandN_key`, which no parameter declares.
 */
const BACTERIA_BAND_CONTROL_DEFAULTS: Readonly<Record<string, number>> = {
    solo: 0,
    mute: 0,
    gain: 0,
    routingMode: 0,
    distortionEnabled: 0,
    distortionMode: 0,
    drive: 25,
    asymmetry: 0,
    foldbackThreshold: 0.7,
    bitDepth: 16,
    sampleRateReduce: 1,
    tubeBias: 0.5,
    // Not drawn, with the handles where a first drawing starts.
    driveCurveDrawn: 0,
    driveCurveX1: 0.21,
    driveCurveY1: -1,
    driveCurveX2: -0.21,
    driveCurveY2: 1,
    filterEnabled: 0,
    filterMode: 0,
    filterCutoff: 8000,
    filterResonance: 0.3,
    filterEnvAmount: 0,
    filterEnvAttack: 5,
    filterEnvRelease: 200,
    chorusEnabled: 0,
    chorusRate: 1.5,
    chorusDepth: 0.4,
    chorusFeedback: 0.2,
    chorusMix: 0.5,
    phaserEnabled: 0,
    phaserRate: 0.5,
    phaserDepth: 0.7,
    phaserFeedback: 0.5,
    phaserMix: 0.5,
    granularEnabled: 0,
    grainFreeze: 0,
    grainSize: 80,
    grainDensity: 15,
    grainPosOffset: 100,
    grainPitch: 0,
    grainMix: 0.5,
    spectralEnabled: 0,
    spectralFreeze: 0,
    spectralBlur: 0.5,
    spectralMix: 0.5,
    freqShiftEnabled: 0,
    freqShiftHz: 0,
    freqShiftMix: 0.5,
    lofiEnabled: 0,
    lofiAmount: 0,
    codecArtifact: 0,
    convolutionEnabled: 0,
    // No body.
    convolutionIr: -1,
    convolutionMix: 0.3,
    convolutionSeparation: 0.5,
};

const BACTERIA_BAND_INDICES = [0, 1, 2, 3, 4, 5];

const BACTERIA_UNDECLARED_DEFAULTS: Readonly<Record<string, number>> = Object.fromEntries([
    ['bypass', 0],
    ...BACTERIA_BAND_INDICES.flatMap((band) =>
        Object.entries(BACTERIA_BAND_CONTROL_DEFAULTS).map(([key, value]) => [`band${band}_${key}`, value] as const)
    ),
]);

const BACTERIA_DESCRIPTOR_DATA: PluginDescriptor = {
    id: 'bacteria',
    name: 'Bacteria',
    vendor: 'Sourdaw',
    format: 'builtin',
    category: 'effect',
    hasCustomUI: true,
    internalParameterValues: { [BACTERIA_LINEAR_CROSSOVER_REVISION_KEY]: BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION },
    parameters: BACTERIA_PARAMS.map((param) => {
        const changesLatency = param.id === 'crossoverMode' || param.id === 'bandCount' || param.id === 'globalRouting';
        const parameter: DeviceParameter = {
            id: param.id,
            deviceId: 'bacteria',
            name: param.label,
            type: param.step === 1 ? 'int' : 'float',
            value: param.default,
            defaultValue: param.default,
            minValue: param.min,
            maxValue: param.max,
            unit: param.unit,
            scaling: param.scaling,
            automatable: !changesLatency,
            hasAutomation: false,
        };
        if (changesLatency) {
            parameter.automationUnavailableReason =
                param.id === 'globalRouting'
                    ? 'Changing Bacteria routing can change its processing latency, and Sourdaw cannot align this automation yet.'
                    : 'Changing Bacteria crossover mode or band count can change its processing latency, and Sourdaw cannot align this automation yet.';
        }
        return parameter;
    }),
    // Undoing a control's first change returns the record to holding no value
    // for it, which needs the value it held until then.
    undeclaredParameterDefaults: BACTERIA_UNDECLARED_DEFAULTS,
};

export const BACTERIA_DESCRIPTOR = applySingleDescriptorGuidance(
    BACTERIA_DESCRIPTOR_DATA,
    descriptorGuidance(
        'bacteria',
        effectGuidance(
            'Combine creative effect modules while balancing the wet path against the source.',
            ['Stage input and output conservatively before stacking nonlinear modules.'],
            ['Module choices, routing, and mix jointly determine the resulting texture.'],
            ['Stacked drive and feedback modules can build level or obscure transients.'],
            {
                availability: 'unavailable',
                reason: 'Bacteria declares no automatic output compensation across its module chain.',
            }
        ),
        // No fallback: every parameter's guidance is authored explicitly.
        undefined,
        {
            ...BACTERIA_BANDS_PARAMETER_GUIDANCE,
            ...BACTERIA_EFFECTS_PARAMETER_GUIDANCE,
            ...BACTERIA_MODULATION_PARAMETER_GUIDANCE,
        }
    )
);
