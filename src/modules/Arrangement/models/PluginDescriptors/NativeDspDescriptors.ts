import { type PluginDescriptor } from '../DeviceParameterTypes';

import { applyDescriptorGuidance } from './DescriptorGuidance';
import { NATIVE_DSP_DESCRIPTORS_GUIDANCE } from './NativeDspDescriptorsGuidance';

/**
 * Band names for the Dutch Oven's Decay Rate EQ, in band order.
 *
 * The same six the overlay draws, so the generic Inspector and the bespoke
 * panel call each band the same thing.
 */
const DECAY_EQ_BAND_LABELS = ['LF', 'LM', 'Mid', 'UM', 'HF', 'Air'] as const;

const NATIVE_DSP_DESCRIPTOR_DATA: PluginDescriptor[] = [
    {
        id: 'dutch-oven',
        name: 'Dutch Oven',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        hasCustomUI: true,
        platform: 'both',
        effectFamily: 'reverb',
        characterTags: ['plate', 'spring'],
        // Absent on saved legacy devices, which keeps their original FDN
        // damping curve. New devices opt into the normalized curve.
        internalParameterValues: { fdn_damping_version: 2 },
        // `decay` is a normalised coefficient, never seconds — the engines
        // convert it through a shared decay law, so the tail has to be read
        // through that same law. Reading the raw value as seconds would cap the
        // estimate near 1 s while the FDN reaches ~29.8 s at the top of the
        // knob, truncating the longest reverbs in the export.
        tail: {
            kind: 'mappedDecaySeconds',
            parameterId: 'decay',
            defaultValue: 0.5,
            law: 'dutch-oven-rt60',
            predelayMsParameterId: 'predelay',
        },
        parameters: [
            {
                id: 'mix',
                deviceId: 'dutch-oven',
                name: 'Mix',
                type: 'float',
                value: 0.3,
                defaultValue: 0.3,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                // Unitless by contract: `decay` is a normalised coefficient,
                // never seconds. Every Dutch Oven engine converts it into its
                // own quantity (an RT60 for the FDN, an IR stretch for the
                // convolution path) through the shared decay law, so this range
                // and that law must be changed together.
                id: 'decay',
                deviceId: 'dutch-oven',
                name: 'Decay',
                type: 'float',
                value: 0.5,
                defaultValue: 0.5,
                minValue: 0,
                maxValue: 0.999,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'damping',
                deviceId: 'dutch-oven',
                name: 'Damping',
                type: 'float',
                // 0.3, not 0.0005: `addDevice` writes this number into
                // `parameterValues` and pushes it through `updateDeviceParam`,
                // so it is what a newly added Dutch Oven sounds like. At
                // 0.0005 the tank's `OnePole` takes 0.0087 dB off at Nyquist,
                // leaving the 6-12 kHz band louder than 400-1200 Hz two seconds
                // into the tail.
                //
                // The plate constructor, the engine reset default and the Damp
                // knob's default all read 0.3; Spring's constructor value is also
                // 0.3. Newly added FDN 8/16 devices map zero as undamped and 0.3
                // as a conventional 0.5x HF RT60; saved unversioned devices
                // retain the curve they were created with. Reverse's `damping`
                // is inert across the whole range.
                value: 0.3,
                defaultValue: 0.3,
                minValue: 0,
                maxValue: 0.999,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'predelay',
                deviceId: 'dutch-oven',
                name: 'Pre-Delay',
                type: 'float',
                value: 15,
                defaultValue: 15,
                minValue: 0,
                maxValue: 500,
                unit: 'ms',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'size',
                deviceId: 'dutch-oven',
                name: 'Size',
                type: 'float',
                value: 0.75,
                defaultValue: 0.75,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'mod_rate',
                deviceId: 'dutch-oven',
                name: 'Mod Rate',
                type: 'float',
                value: 1.0,
                defaultValue: 1.0,
                minValue: 0.1,
                maxValue: 5.0,
                unit: 'Hz',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'mod_depth',
                deviceId: 'dutch-oven',
                name: 'Mod Depth',
                type: 'float',
                value: 0.3,
                defaultValue: 0.3,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'diffusion',
                deviceId: 'dutch-oven',
                name: 'Diffusion',
                type: 'float',
                value: 0.75,
                defaultValue: 0.75,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'high_cut',
                deviceId: 'dutch-oven',
                name: 'High Cut',
                type: 'float',
                value: 12000,
                defaultValue: 12000,
                minValue: 1000,
                maxValue: 20000,
                unit: 'Hz',
                scaling: 'log',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'low_cut',
                deviceId: 'dutch-oven',
                name: 'Low Cut',
                type: 'float',
                value: 80,
                defaultValue: 80,
                minValue: 20,
                maxValue: 1000,
                unit: 'Hz',
                scaling: 'log',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'width',
                deviceId: 'dutch-oven',
                name: 'Width',
                type: 'float',
                value: 1.0,
                defaultValue: 1.0,
                minValue: 0,
                maxValue: 2,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'freeze',
                deviceId: 'dutch-oven',
                name: 'Freeze',
                type: 'bool',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'shimmer',
                deviceId: 'dutch-oven',
                name: 'Shimmer',
                type: 'bool',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'shimmer_amount',
                deviceId: 'dutch-oven',
                name: 'Shimmer Amount',
                type: 'float',
                value: 0.2,
                defaultValue: 0.2,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'shimmer_pitch',
                deviceId: 'dutch-oven',
                name: 'Shimmer Pitch',
                type: 'float',
                value: 1,
                defaultValue: 1,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: false,
                hasAutomation: false,
            },
            {
                id: 'gravity',
                deviceId: 'dutch-oven',
                name: 'Gravity',
                type: 'float',
                value: 0.5,
                defaultValue: 0.5,
                minValue: -1,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'saturation',
                deviceId: 'dutch-oven',
                name: 'Saturation',
                type: 'bool',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: false,
                hasAutomation: false,
            },
            {
                // `automatable: false` alongside `vintage` and `algorithm`,
                // the device's other selectors: an automation lane
                // interpolates, and a curve index between 0 and 1 is not a
                // curve. The switch belongs on the panel, not on a ramp.
                id: 'saturation_type',
                deviceId: 'dutch-oven',
                name: 'Saturation Curve',
                type: 'int',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                maxValue: 2,
                unit: '',
                automatable: false,
                hasAutomation: false,
            },
            {
                id: 'early_late',
                deviceId: 'dutch-oven',
                name: 'Early/Late',
                type: 'float',
                value: 0.4,
                defaultValue: 0.4,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            {
                id: 'density',
                deviceId: 'dutch-oven',
                name: 'Density',
                type: 'float',
                value: 1.0,
                defaultValue: 1.0,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: true,
                hasAutomation: false,
            },
            // Six bands of decay-time multiplier, 0.25x…4.0x, centred at 100,
            // 400, 1200, 3500, 8000 and 12000 Hz. The wire ids and the band
            // order must match the engine's `PARAM_NAMES` / `default_bands()`.
            //
            // Declared as ordinary rows rather than a bespoke surface, so the
            // generic Inspector, automation, MIDI learn and the LLM action
            // bridge can reach them; none of those knows the overlay exists.
            // `automatable: true`: a decay curve that opens over the length of
            // a phrase is an ordinary reverb move, and the engine takes these
            // writes at block rate through the same `set_param` as any
            // continuous control.
            //
            // The range matches the overlay's travel and each answering engine's
            // `value.clamp(0.25, 4.0)`, so all three must change together.
            ...([0, 1, 2, 3, 4, 5] as const).map((band) => ({
                id: `decay_eq_${band}`,
                deviceId: 'dutch-oven' as const,
                name: `Decay EQ ${DECAY_EQ_BAND_LABELS[band]}`,
                type: 'float' as const,
                value: 1,
                defaultValue: 1,
                minValue: 0.25,
                maxValue: 4,
                unit: 'x',
                automatable: true,
                hasAutomation: false,
            })),
            {
                id: 'algorithm',
                deviceId: 'dutch-oven',
                name: 'Algorithm',
                type: 'int',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                // 6 is Reverse, the highest value the selector can produce. 4
                // and 5 fall inside the range but are not legal settings: they
                // belong to the convolution-backed engines, which need an
                // impulse response no code can supply. Both the engine
                // dispatch and the legal-set fallback map them to Plate.
                maxValue: 6,
                // The set says what the range cannot: `maxValue: 6` makes 4 and
                // 5 look like settings; they are the `_ =>` arm of the engine
                // dispatch, which is Plate. `fallback` rather than `floor`
                // because a `match` has no neighbours — 4 lands on Plate, not on
                // the Spring below it.
                legalSet: { values: [0, 1, 2, 3, 6], resolution: 'fallback', fallback: 0 },
                unit: '',
                automatable: false,
                hasAutomation: false,
            },
            {
                id: 'vintage',
                deviceId: 'dutch-oven',
                name: 'Vintage',
                type: 'int',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                maxValue: 2,
                unit: '',
                automatable: false,
                hasAutomation: false,
            },
        ],
    },
    {
        id: 'native-scoring',
        name: 'Scoring',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'analyzer',
        hasCustomUI: true,
        platform: 'both',
        parameters: [
            {
                id: 'a4_hz',
                deviceId: 'native-scoring',
                name: 'A4 Reference',
                type: 'float',
                value: 440,
                defaultValue: 440,
                minValue: 400,
                maxValue: 490,
                unit: 'Hz',
                automatable: false,
                hasAutomation: false,
            },
            {
                id: 'mute',
                deviceId: 'native-scoring',
                name: 'Mute Output',
                type: 'bool',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: false,
                hasAutomation: false,
            },
            {
                id: 'tone',
                deviceId: 'native-scoring',
                name: 'Reference Tone',
                type: 'bool',
                value: 0,
                defaultValue: 0,
                minValue: 0,
                maxValue: 1,
                unit: '',
                automatable: false,
                hasAutomation: false,
            },
        ],
    },
];

export const NATIVE_DSP_DESCRIPTORS = applyDescriptorGuidance(
    NATIVE_DSP_DESCRIPTOR_DATA,
    NATIVE_DSP_DESCRIPTORS_GUIDANCE
);
