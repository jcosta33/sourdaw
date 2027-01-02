import { type ReactElement, useLayoutEffect, useState } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { DEFAULT_PATCH } from '../../models/BacteriaPatch';
import { createBacteriaParameterControl } from '../../useCases/bacteriaParamBridge/createBacteriaParameterControl';
import { formatLevel } from '../helpers/signalPathLayout';

type TrimKnobProps = { deviceId: string; committedValue: number };

export function BacteriaInputGainKnob({ deviceId, committedValue }: TrimKnobProps): ReactElement {
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() =>
        createBacteriaParameterControl(
            deviceId,
            { id: 'inputGain', defaultValue: DEFAULT_PATCH.inputGain, name: 'Input gain' },
            setPreview
        )
    );
    useLayoutEffect(() => control.connect(), [control]);
    const value = preview ?? committedValue;
    return (
        <div onPointerCancelCapture={control.cancel} onLostPointerCaptureCapture={control.cancel}>
            <DeviceKnob
                size="panel"
                name="Input"
                value={value}
                formatValue={(current, fineDecimals) => formatLevel(current, fineDecimals)}
                onChange={control.change}
                gestureAuthority={control.gestureAuthority}
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                defaultValue={DEFAULT_PATCH.inputGain}
                bipolar
                arcColor="var(--color-part-ivory)"
                paramId="inputGain"
            />
        </div>
    );
}

export function BacteriaOutputGainKnob({ deviceId, committedValue }: TrimKnobProps): ReactElement {
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() =>
        createBacteriaParameterControl(
            deviceId,
            { id: 'outputGain', defaultValue: DEFAULT_PATCH.outputGain, name: 'Output gain' },
            setPreview
        )
    );
    useLayoutEffect(() => control.connect(), [control]);
    const value = preview ?? committedValue;
    return (
        <div onPointerCancelCapture={control.cancel} onLostPointerCaptureCapture={control.cancel}>
            <DeviceKnob
                size="panel"
                name="Output"
                value={value}
                formatValue={(current, fineDecimals) => formatLevel(current, fineDecimals)}
                onChange={control.change}
                gestureAuthority={control.gestureAuthority}
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                defaultValue={DEFAULT_PATCH.outputGain}
                bipolar
                arcColor="var(--color-part-ivory)"
                paramId="outputGain"
            />
        </div>
    );
}
