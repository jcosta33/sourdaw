import { type ReactElement } from 'react';

import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';

import { CRUST_PRESET_GROUPS } from '../../useCases/crustPresets';
import { selectCrustFactoryPreset } from '../../useCases/selectCrustFactoryPreset';

/** Crust's factory presets. The marked row is the preset the window names, if it names one. */
export const CrustPresetMenu = ({ deviceId, presetName }: { deviceId: string; presetName: string }): ReactElement => (
    <DevicePresetMenu
        deviceName="Crust"
        groups={CRUST_PRESET_GROUPS}
        currentName={presetName}
        onChoose={(presetId) => {
            void selectCrustFactoryPreset(deviceId, presetId);
        }}
    />
);
