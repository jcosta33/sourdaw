import { type FermenterPatch } from '../../models/FermenterPatch';

// Consumer-local shapes, structurally identical to Arrangement's
// SoundPreset/DevicePreset for the fields this factory emits.
export type DevicePreset = {
    type: string;
    name: string;
    parameterValues: Record<string, number>;
};
type SoundPresetCategory = 'synth' | 'bass' | 'pad' | 'lead' | 'keys' | 'drums' | 'fx' | 'vocal' | 'guitar' | 'strings';
export type SoundPreset = {
    id: string;
    name: string;
    category: SoundPresetCategory;
    subcategory?: string;
    description: string;
    trackKind: 'midi' | 'audio';
    devices: DevicePreset[];
    tags: string[];
    author: string;
    isFactory: boolean;
};
export type FermenterPresetSpec = [
    id: string,
    name: string,
    category: SoundPresetCategory,
    description: string,
    tags: string[],
    overrides: Partial<FermenterPatch>,
];
