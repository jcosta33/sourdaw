import { type ReactElement } from 'react';

import { type GrinderPatch } from '../../../models/GrinderPatch';
import { useGrinderGainControl } from '../useGrinderGainControl';

import { GrinderKnob } from './GrinderPanelPrimitives';

function GrinderGainKnob({ deviceId, committedValue }: { deviceId: string; committedValue: number }): ReactElement {
    const { preview, control } = useGrinderGainControl(deviceId);
    return (
        <GrinderKnob
            deviceId={deviceId}
            value={preview ?? committedValue}
            param="gain"
            label="Gain"
            min={0}
            max={10}
            step={0.1}
            defaultValue={5}
            control={control}
        />
    );
}

export function GrinderToneControls({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <>
            <GrinderGainKnob key={deviceId} deviceId={deviceId} committedValue={patch.gain} />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.bass}
                param="bass"
                label="Bass"
                min={0}
                max={10}
                step={0.1}
                defaultValue={5}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.mid}
                param="mid"
                label="Mid"
                min={0}
                max={10}
                step={0.1}
                defaultValue={5}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.treble}
                param="treble"
                label="Treble"
                min={0}
                max={10}
                step={0.1}
                defaultValue={5}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.master}
                param="master"
                label="Master"
                min={0}
                max={10}
                step={0.1}
                defaultValue={5}
            />
        </>
    );
}
