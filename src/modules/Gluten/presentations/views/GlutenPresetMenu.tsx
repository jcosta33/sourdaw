import { type ReactElement } from 'react';

import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';

import { GLUTEN_PRESET_GROUPS } from '../../useCases/glutenPresets';
import { selectGlutenFactoryPreset } from '../../useCases/selectGlutenFactoryPreset';
import { describePreset } from '../helpers/formatGlutenValue';

const DESCRIBED_GROUPS = GLUTEN_PRESET_GROUPS.map((group) => ({
    category: group.category,
    presets: group.presets.map((preset) => ({
        id: preset.id,
        name: preset.name,
        description: describePreset(preset.patch),
    })),
}));

/** Gluten's factory presets, each described by its settings. */
export const GlutenPresetMenu = ({ deviceId, presetName }: { deviceId: string; presetName: string }): ReactElement => (
    <DevicePresetMenu
        deviceName="Gluten"
        groups={DESCRIBED_GROUPS}
        currentName={presetName}
        onChoose={(presetId) => {
            void selectGlutenFactoryPreset(deviceId, presetId);
        }}
    />
);
