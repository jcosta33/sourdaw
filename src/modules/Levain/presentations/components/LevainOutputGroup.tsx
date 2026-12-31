import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { LEVAIN_PART_ARC_COLOR } from '../helpers/levainPartColours';
import { percentText } from '../helpers/levainReadouts';

import { LevainStripGroup } from './LevainStripGroup';

import type { useLevainMasterGesture } from '../hooks/useLevainMasterGesture';

export function LevainOutputGroup({
    deviceId,
    master,
}: {
    deviceId: string;
    master: ReturnType<typeof useLevainMasterGesture>;
}): ReactElement {
    return (
        <LevainStripGroup name="Output">
            <div className="flex w-[102px] justify-center">
                <DeviceKnob
                    key={deviceId}
                    size="panel-lg"
                    name="Master"
                    valueText={percentText(master.displayedValue)}
                    value={master.displayedValue}
                    onChange={master.change}
                    gestureAuthority={master.authority}
                    onGestureCancel={master.cancel}
                    paramId="masterGain"
                    min={0}
                    max={2}
                    step={0.01}
                    defaultValue={0.8}
                    arcColor={LEVAIN_PART_ARC_COLOR}
                />
            </div>
        </LevainStripGroup>
    );
}
