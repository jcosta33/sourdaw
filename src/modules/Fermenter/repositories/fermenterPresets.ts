import { type FermenterPatch, DEFAULT_PATCH } from '../models/FermenterPatch';

import { acousticPresetSpecs } from './fermenterPresets/acousticPresetSpecs';
import { classicSynthPresetSpecs } from './fermenterPresets/classicSynthPresetSpecs';
import { type DevicePreset, type FermenterPresetSpec, type SoundPreset } from './fermenterPresets/fermenterPresetTypes';
import { malletStringPresetSpecs } from './fermenterPresets/malletStringPresetSpecs';
import { padKeyStringPresetSpecs } from './fermenterPresets/padKeyStringPresetSpecs';
import { starterPresetSpecs } from './fermenterPresets/starterPresetSpecs';
import { synthDrumEffectPresetSpecs } from './fermenterPresets/synthDrumEffectPresetSpecs';
import { worldTexturePresetSpecs } from './fermenterPresets/worldTexturePresetSpecs';

const AUTHOR = 'Sourdaw';

function fermenterDevice(name: string, overrides: Partial<FermenterPatch> = {}): DevicePreset {
    const patch = { ...DEFAULT_PATCH, ...overrides, name };
    const parameterValues: Record<string, number> = {};
    for (const [key, value] of Object.entries(patch)) {
        if (key === 'version' || key === 'name' || key === 'macroMappings') {
            continue;
        }
        if (key === 'macros') {
            for (const [i, v] of (value as number[]).entries()) {
                parameterValues[`macro${i}`] = v;
            }
        } else {
            parameterValues[key] = value as number;
        }
    }
    return { type: 'fermenter', name, parameterValues };
}

function p([id, name, cat, desc, tags, ov]: FermenterPresetSpec): SoundPreset {
    return {
        id: `fermenter-${id}`,
        name,
        category: cat,
        subcategory: 'fermenter',
        description: desc,
        trackKind: 'midi',
        devices: [fermenterDevice(name, ov)],
        tags: ['fermenter', ...tags],
        author: AUTHOR,
        isFactory: true,
    };
}

const presetSpecs: FermenterPresetSpec[] = [
    ...starterPresetSpecs,
    ...padKeyStringPresetSpecs,
    ...synthDrumEffectPresetSpecs,
    ...worldTexturePresetSpecs,
    ...classicSynthPresetSpecs,
    ...acousticPresetSpecs,
    ...malletStringPresetSpecs,
];

export const FERMENTER_PRESETS: SoundPreset[] = presetSpecs.map((spec) => p(spec));
