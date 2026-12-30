import { type ReactElement } from 'react';

import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';

import { selectBacteriaFactoryPreset } from '../../useCases/bacteriaParamBridge/selectBacteriaFactoryPreset';
import { BACTERIA_PRESET_GROUPS } from '../../useCases/bacteriaPresets';

export const BacteriaPresetMenu = ({
    deviceId,
    presetName,
}: {
    deviceId: string;
    presetName: string;
}): ReactElement => (
    <DevicePresetMenu
        deviceName="Bacteria"
        groups={BACTERIA_PRESET_GROUPS}
        currentName={presetName}
        onChoose={(presetId) => {
            void selectBacteriaFactoryPreset(deviceId, presetId);
        }}
    />
);
