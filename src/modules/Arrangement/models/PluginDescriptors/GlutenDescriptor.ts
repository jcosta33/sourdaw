/**
 * Gluten — multi-topology bus compressor plugin descriptor.
 * Registers Gluten as an effect that can be added to any track.
 *
 * Parameter data is inlined rather than imported so models never cross module
 * boundaries; duplication is intentional.
 */

import { type DeviceParameter, type PluginDescriptor, type PluginParamDef } from '../DeviceParameterTypes';

import { applySingleDescriptorGuidance, descriptorGuidance } from './DescriptorGuidance';
import { GLUTEN_CHARACTER_PARAMETER_GUIDANCE } from './GlutenDescriptorGuidanceCharacter';
import { GLUTEN_COMPRESSION_PARAMETER_GUIDANCE } from './GlutenDescriptorGuidanceCompression';
import { effectGuidance } from './GuidanceProfiles';

const GLUTEN_PARAMS: readonly PluginParamDef[] = [
    { id: 'topology', label: 'Topology', min: 0, max: 3, default: 0, unit: '', step: 1 },
    // style enum: glue=0, punch=1, smooth=2, pump=3. The engine consumes
    // `style` and the bridge pushes it; without this entry the generic
    // param/automation system that reads this descriptor cannot see it.
    { id: 'style', label: 'Style', min: 0, max: 3, default: 0, unit: '', step: 1 },
    { id: 'amount', label: 'Amount', min: 0, max: 100, default: 50, unit: '%', step: 1 },
    { id: 'threshold', label: 'Threshold', min: -60, max: 0, default: -18, unit: 'dB', step: 0.5 },
    { id: 'ratio', label: 'Ratio', min: 1, max: 20, default: 4, unit: ':1', step: 0.5 },
    { id: 'attack', label: 'Attack', min: 0.02, max: 250, default: 10, unit: 'ms', step: 0.1, scaling: 'log' },
    // No `step`: the builder below reuses `step` as a *type* oracle
    // (`step === 1 ? 'int' : 'float'`), and `int` would declare only integers
    // legal, but the engine holds this as `value.clamp(25.0, 5000.0)`. A 1 ms
    // grid at the 25 ms end of a log control is 4% of the setting. The knob's
    // own step comes from `deriveStep` and is overridden for log controls.
    { id: 'release', label: 'Release', min: 25, max: 5000, default: 300, unit: 'ms', scaling: 'log' },
    { id: 'knee', label: 'Knee', min: 0, max: 30, default: 6, unit: 'dB', step: 0.5 },
    { id: 'makeup', label: 'Makeup', min: -12, max: 24, default: 0, unit: 'dB', step: 0.5 },
    { id: 'mix', label: 'Mix', min: 0, max: 1, default: 1, unit: '', step: 0.01 },
    { id: 'autoMakeup', label: 'Auto Makeup', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'autoRelease', label: 'Auto Release', min: 0, max: 1, default: 1, unit: '', step: 1 },
    { id: 'range', label: 'Range', min: 0, max: 60, default: 15, unit: 'dB', step: 1 },
    { id: 'lookahead', label: 'Lookahead', min: 0, max: 20, default: 0, unit: 'ms', step: 0.5 },
    { id: 'deltaListen', label: 'Delta Listen', min: 0, max: 1, default: 0, unit: '', step: 1 },
    // No `step`, same reason: `scLpfFreq` and `scEqFreq` already carry non-unit
    // steps and are `float`, so this makes the three sidechain filter corners
    // agree instead of one being `int`.
    { id: 'scHpfFreq', label: 'SC HPF', min: 20, max: 500, default: 80, unit: 'Hz', scaling: 'log' },
    { id: 'scHpfEnabled', label: 'SC HPF On', min: 0, max: 1, default: 1, unit: '', step: 1 },
    { id: 'thrust', label: 'Thrust', min: 0, max: 2, default: 0, unit: '', step: 1 },
    { id: 'detection', label: 'Detection', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'scLpfFreq', label: 'SC LPF', min: 1000, max: 20000, default: 20000, unit: 'Hz', step: 100, scaling: 'log' },
    { id: 'scLpfEnabled', label: 'SC LPF On', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'scEqFreq', label: 'SC EQ', min: 20, max: 20000, default: 1000, unit: 'Hz', step: 10, scaling: 'log' },
    { id: 'scEqGain', label: 'EQ Gain', min: -18, max: 18, default: 0, unit: 'dB', step: 0.5 },
    { id: 'scEqQ', label: 'EQ Q', min: 0.1, max: 10, default: 1, unit: '', step: 0.1 },
    { id: 'scEqEnabled', label: 'SC EQ On', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'extSidechain', label: 'Ext SC', min: 0, max: 1, default: 0, unit: '', step: 1 },
    // `ConfigurableOversample` implements 1x, 2x and 4x, so 3 is a position
    // with no stage behind it. Gluten's own panel and `clampOversampling` offer
    // and store only {1,2,4}; this is the same set declared where the generic
    // Inspector, automation and the model action bridge can read it.
    {
        id: 'oversampling',
        label: 'OS',
        min: 1,
        max: 4,
        // 1× by default: a fresh Gluten is a VCA, whose stage is not
        // oversampled. Keep in step with `DEFAULT_PATCH.oversampling`.
        default: 1,
        unit: '',
        step: 1,
        legalSet: { values: [1, 2, 4], resolution: 'floor' },
    },
    { id: 'stereoLink', label: 'Stereo Link', min: 0, max: 1, default: 1, unit: '', step: 0.01 },
    { id: 'stereoMode', label: 'Stereo Mode', min: 0, max: 3, default: 0, unit: '', step: 1 },
    { id: 'inputGain', label: 'Input Gain', min: -12, max: 24, default: 0, unit: 'dB', step: 0.5 },
    { id: 'outputGain', label: 'Output Gain', min: -24, max: 24, default: 0, unit: 'dB', step: 0.5 },
    { id: 'xfmrDrive', label: 'Transformer', min: 0, max: 3, default: 1.2, unit: '', step: 0.01 },
    { id: 'jfetK3', label: 'Odd', min: 0, max: 0.5, default: 0.15, unit: '', step: 0.01 },
    { id: 'xfmrK2', label: 'Even', min: 0, max: 0.3, default: 0, unit: '', step: 0.01 },
    { id: 'allButtons', label: 'All Buttons', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'limitMode', label: 'Limit Mode', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'recovery', label: 'Recovery', min: 1, max: 5, default: 3, unit: '', step: 1 },
    { id: 'vcaCharacter', label: 'VCA Color', min: 0, max: 0.02, default: 0.003, unit: '', step: 0.001 },
    { id: 'vcaType', label: 'VCA Type', min: 0, max: 2, default: 1, unit: '', step: 1 },
    { id: 'feedForward', label: 'Feed-Forward', min: 0, max: 1, default: 0, unit: '', step: 1 },
    { id: 'blendTopology', label: 'Blend Topo', min: 0, max: 3, default: 1, unit: '', step: 1 },
    { id: 'blendAmount', label: 'Blend', min: 0, max: 1, default: 0, unit: '', step: 0.01 },
    { id: 'gainMatchBypass', label: 'Gain Match', min: 0, max: 1, default: 0, unit: '', step: 1 },
];

const GLUTEN_DESCRIPTOR_DATA: PluginDescriptor = {
    id: 'gluten',
    name: 'Gluten',
    vendor: 'Sourdaw',
    format: 'builtin',
    category: 'effect',
    hasCustomUI: true,
    parameters: GLUTEN_PARAMS.map((param) => {
        const parameter: DeviceParameter = {
            id: param.id,
            deviceId: 'gluten',
            name: param.label,
            type: param.step === 1 ? 'int' : 'float',
            value: param.default,
            defaultValue: param.default,
            minValue: param.min,
            maxValue: param.max,
            legalSet: param.legalSet,
            unit: param.unit,
            scaling: param.scaling,
            automatable: param.id !== 'lookahead',
            hasAutomation: false,
        };
        if (param.id === 'lookahead') {
            parameter.automationUnavailableReason =
                'Changing Gluten Lookahead changes its processing latency, and Sourdaw cannot align this automation yet.';
        }
        return parameter;
    }),
};

export const GLUTEN_DESCRIPTOR = applySingleDescriptorGuidance(
    GLUTEN_DESCRIPTOR_DATA,
    descriptorGuidance(
        'gluten',
        effectGuidance(
            'Use topology and timing to shape bus dynamics, then restore only the level needed for comparison.',
            ['Confirm sidechain availability before planning ducking and level-match makeup against bypass.'],
            ['Topology, style, threshold, ratio, timing, and mix determine the bus response together.'],
            ['Aggressive ratios and makeup can flatten transients or overload the next stage.'],
            {
                availability: 'provided',
                parameterId: 'makeup',
                detail: 'Gluten makeup gain restores deliberate level after compression.',
            }
        ),
        // No fallback: every parameter has authored guidance.
        undefined,
        { ...GLUTEN_COMPRESSION_PARAMETER_GUIDANCE, ...GLUTEN_CHARACTER_PARAMETER_GUIDANCE }
    )
);
