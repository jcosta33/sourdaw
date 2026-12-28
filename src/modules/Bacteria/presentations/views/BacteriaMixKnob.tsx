import { type ReactElement, useLayoutEffect, useState } from 'react';

import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Stack } from '#/components/layout';

import { DEFAULT_PATCH } from '../../models/BacteriaPatch';
import { createBacteriaMixControl } from '../../useCases/bacteriaParamBridge/createBacteriaMixControl';

function formatMixPercent(value: number): string {
    return `${Math.round(value * 100)}%`;
}

export function BacteriaMixKnob({
    deviceId,
    committedValue,
}: {
    deviceId: string;
    committedValue: number;
}): ReactElement {
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() => createBacteriaMixControl(deviceId, setPreview));
    useLayoutEffect(() => control.connect(), [control]);
    const value = preview ?? committedValue;
    const percentText = formatMixPercent(value);
    return (
        <Stack
            align="center"
            gap={1}
            className="min-w-[58px]"
            onPointerCancelCapture={control.cancel}
            onLostPointerCaptureCapture={control.cancel}
        >
            <RotaryKnob
                value={value}
                onChange={control.change}
                gestureAuthority={control.gestureAuthority}
                min={0}
                max={1}
                step={0.01}
                defaultValue={DEFAULT_PATCH.mix}
                size="sm"
                tone="mint"
                paramId="mix"
                aria-label="Mix"
                aria-valuetext={percentText}
            />
            <span className="text-micro leading-none text-muted-foreground">Mix</span>
            <span aria-hidden="true" className="font-mono text-nano text-muted-foreground">
                {percentText}
            </span>
        </Stack>
    );
}
