import { type ReactElement, useLayoutEffect, useState } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';

import { DEFAULT_PATCH } from '../../models/BacteriaPatch';
import { createBacteriaParameterControl } from '../../useCases/bacteriaParamBridge/createBacteriaParameterControl';
import { formatLevel } from '../helpers/signalPathLayout';

type TrimKnobProps = { deviceId: string; committedValue: number };

const TRIMS = {
    inputGain: { label: 'Input', name: 'Input gain' },
    outputGain: { label: 'Output', name: 'Output gain' },
} as const;

function BacteriaTrimKnob({
    deviceId,
    committedValue,
    id,
}: TrimKnobProps & { id: keyof typeof TRIMS }): ReactElement {
    const { label, name } = TRIMS[id];
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() =>
        createBacteriaParameterControl(deviceId, { id, defaultValue: DEFAULT_PATCH[id], name }, setPreview)
    );
    useLayoutEffect(() => control.connect(), [control]);
    const value = preview ?? committedValue;
    return (
        <div onPointerCancelCapture={control.cancel} onLostPointerCaptureCapture={control.cancel}>
            <DeviceKnob
                size="panel"
                name={label}
                value={value}
                valueText={formatLevel(value)}
                onChange={control.change}
                gestureAuthority={control.gestureAuthority}
                min={GAIN_TRIM_DB.min}
                max={GAIN_TRIM_DB.max}
                step={0.5}
                defaultValue={DEFAULT_PATCH[id]}
                bipolar
                arcColor="var(--color-part-ivory)"
                paramId={id}
            />
        </div>
    );
}

export function BacteriaInputGainKnob(props: TrimKnobProps): ReactElement {
    return <BacteriaTrimKnob {...props} id="inputGain" />;
}

export function BacteriaOutputGainKnob(props: TrimKnobProps): ReactElement {
    return <BacteriaTrimKnob {...props} id="outputGain" />;
}
