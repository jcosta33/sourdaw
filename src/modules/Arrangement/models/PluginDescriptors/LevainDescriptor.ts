/**
 * Levain — levain instrument plugin descriptor.
 * Registers the Levain suite as a proper instrument that can be added to MIDI tracks.
 */

import { type PluginDescriptor } from '../DeviceParameterTypes';

import { applySingleDescriptorGuidance, descriptorGuidance } from './DescriptorGuidance';
import { LEVAIN_GUIDANCE, LEVAIN_PARAMETER_GUIDANCE } from './LevainDescriptorGuidance';

const LEVAIN_DESCRIPTOR_DATA: PluginDescriptor = {
    id: 'levain',
    name: 'Levain',
    vendor: 'Sourdaw',
    format: 'builtin',
    category: 'instrument',
    hasCustomUI: true,
    parameters: [
        {
            id: 'masterGain',
            deviceId: 'levain',
            name: 'Master',
            type: 'float',
            value: 0.8,
            defaultValue: 0.8,
            minValue: 0,
            maxValue: 2,
            unit: '',
            automatable: true,
            hasAutomation: false,
        },
        {
            id: 'humanize',
            deviceId: 'levain',
            name: 'Humanize',
            type: 'float',
            value: 0.5,
            defaultValue: 0.5,
            minValue: 0,
            maxValue: 1,
            unit: '',
            automatable: true,
            hasAutomation: false,
        },
        {
            id: 'vibratoDepth',
            deviceId: 'levain',
            name: 'Vibrato',
            type: 'float',
            value: 0,
            defaultValue: 0,
            minValue: 0,
            maxValue: 1,
            unit: '',
            automatable: true,
            hasAutomation: false,
        },
        {
            id: 'legatoEnabled',
            deviceId: 'levain',
            name: 'Legato',
            type: 'bool',
            value: 1,
            defaultValue: 1,
            minValue: 0,
            maxValue: 1,
            unit: '',
            automatable: true,
            hasAutomation: false,
        },
        {
            id: 'autoDivisi',
            deviceId: 'levain',
            name: 'Auto-Divisi',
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
            id: 'ensembleTiming',
            deviceId: 'levain',
            name: 'Ensemble',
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
    undeclaredParameterDefaults: {
        macroDynamics: 0.5,
        macroExpression: 1,
        macroVibrato: 0,
        macroTightness: 0.5,
        macroSpace: 0.5,
        macroTone: 0.5,
        macroAttack: 0.5,
        macroRelease: 0.5,
    },
};

export const LEVAIN_DESCRIPTOR = applySingleDescriptorGuidance(
    LEVAIN_DESCRIPTOR_DATA,
    // No fallback: every parameter has authored guidance.
    descriptorGuidance('levain', LEVAIN_GUIDANCE, undefined, LEVAIN_PARAMETER_GUIDANCE)
);
