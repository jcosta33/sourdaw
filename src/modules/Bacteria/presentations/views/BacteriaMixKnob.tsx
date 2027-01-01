import { type ReactElement, useLayoutEffect, useState } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { DEFAULT_PATCH } from '../../models/BacteriaPatch';
import { createBacteriaParameterControl } from '../../useCases/bacteriaParamBridge/createBacteriaParameterControl';
import { formatBacteriaKnobReading } from '../helpers/formatBacteriaReading';

export function BacteriaMixKnob({
    deviceId,
    committedValue,
}: {
    deviceId: string;
    committedValue: number;
}): ReactElement {
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() =>
        createBacteriaParameterControl(
            deviceId,
            { id: 'mix', defaultValue: DEFAULT_PATCH.mix, name: 'Mix' },
            setPreview
        )
    );
    useLayoutEffect(() => control.connect(), [control]);
    const value = preview ?? committedValue;
    return (
        <div onPointerCancelCapture={control.cancel} onLostPointerCaptureCapture={control.cancel}>
            <DeviceKnob
                size="panel"
                name="Mix"
                value={value}
                formatValue={(current, fineDecimals) => formatBacteriaKnobReading(current, 'share', fineDecimals)}
                onChange={control.change}
                gestureAuthority={control.gestureAuthority}
                min={0}
                max={1}
                step={0.01}
                defaultValue={DEFAULT_PATCH.mix}
                arcColor="var(--color-part-ivory)"
                paramId="mix"
            />
        </div>
    );
}
