import { type SoundPreset } from '../../models/SoundPreset';
import { deviceCreationState } from '../device/deviceCreationState';

export const TOASTER_DEFAULT_PRESET_ID = 'toaster-default';

export function createSidebarPresetDeviceState(preset: SoundPreset, deviceType: string) {
    if (preset.isFactory && preset.id === TOASTER_DEFAULT_PRESET_ID && deviceType === 'toaster') {
        return deviceCreationState.create(deviceType);
    }
    return undefined;
}

/**
 * Sidebar instrument shortcuts are catalog entries, not presentation-owned
 * device writes. Keeping them here lets the command compiler materialize and
 * validate them exactly like every saved or factory preset.
 */
export const SIDEBAR_INSTRUMENT_PRESETS: readonly SoundPreset[] = Object.freeze([
    {
        id: 'fermenter-default',
        name: 'Fermenter',
        category: 'synth',
        description: 'Fermenter synthesizer',
        trackKind: 'midi',
        devices: [{ type: 'fermenter', name: 'Fermenter', parameterValues: {} }],
        tags: ['synth', 'wavetable', 'analog'],
        author: 'Sourdaw',
        isFactory: true,
    },
    {
        id: 'levain-default',
        name: 'Levain',
        category: 'keys',
        description: 'Levain instrument',
        trackKind: 'midi',
        devices: [{ type: 'levain', name: 'Levain', parameterValues: {} }],
        tags: ['levain', 'strings', 'brass', 'woodwinds'],
        author: 'Sourdaw',
        isFactory: true,
    },
    {
        id: 'sampler-default',
        name: 'Sampler',
        category: 'keys',
        description: 'Unified Sampler Suite',
        trackKind: 'midi',
        devices: [{ type: 'builtin-crumbs', name: 'Sampler', parameterValues: {} }],
        tags: ['sampler', 'sample', 'playback'],
        author: 'Sourdaw',
        isFactory: true,
    },
    {
        id: TOASTER_DEFAULT_PRESET_ID,
        name: 'Toaster Kit',
        category: 'drums',
        description: 'Toaster drum machine',
        trackKind: 'folder',
        devices: [{ type: 'toaster', name: 'Toaster', parameterValues: {} }],
        tags: ['drums', 'toaster', 'pads'],
        author: 'Sourdaw',
        isFactory: true,
    },
    {
        id: 'grand-boule-default',
        name: 'Grand Boule',
        category: 'keys',
        description: 'Grand Boule piano',
        trackKind: 'midi',
        devices: [{ type: 'grand-boule', name: 'Grand Boule', parameterValues: {} }],
        tags: ['piano', 'grand-boule', 'keys'],
        author: 'Sourdaw',
        isFactory: true,
    },
]);
