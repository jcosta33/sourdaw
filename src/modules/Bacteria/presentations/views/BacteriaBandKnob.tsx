import { type ReactElement, useLayoutEffect, useState } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { createBacteriaParameterControl } from '../../useCases/bacteriaParamBridge/createBacteriaParameterControl';
import { BACTERIA_BAND_KNOBS, type BacteriaBandKnobKey } from '../helpers/bacteriaBandKnobs';
import { formatBacteriaReading, formatSpokenBacteriaReading } from '../helpers/formatBacteriaReading';

type BacteriaBandKnobProps = {
    deviceId: string;
    bandIndex: number;
    knobKey: BacteriaBandKnobKey;
    committedValue: number;
    /** Why the knob has no effect right now, or null while it has one. */
    reason: string | null;
    /** Told what the knob shows ahead of the project, and undefined once it shows the saved value. */
    onPreview: (value: number | undefined) => void;
};

/** One band value's knob. It belongs to the device and id it mounted with, so key it by both. */
export function BacteriaBandKnob({
    deviceId,
    bandIndex,
    knobKey,
    committedValue,
    reason,
    onPreview,
}: BacteriaBandKnobProps): ReactElement {
    const { label, min, max, step, fineStep, defaultValue, reading, scale, bipolar } = BACTERIA_BAND_KNOBS[knobKey];
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() =>
        createBacteriaParameterControl(
            deviceId,
            { id: `band${bandIndex}_${knobKey}`, defaultValue, name: label },
            (next) => {
                setPreview(next);
                onPreview(next);
            }
        )
    );
    useLayoutEffect(() => control.connect(), [control]);
    const held = preview ?? committedValue;
    // A saved fraction of a whole-number value is shown, and moved from, as the engine plays it.
    const value = fineStep === 1 ? Math.trunc(held) : held;
    return (
        <div
            className="flex w-14 justify-center"
            onPointerCancelCapture={control.cancel}
            onLostPointerCaptureCapture={control.cancel}
        >
            <DeviceControlReason reason={reason}>
                {(reasonId) => (
                    <DeviceKnob
                        size="panel"
                        name={label}
                        value={value}
                        valueText={formatBacteriaReading(value, reading)}
                        spokenText={formatSpokenBacteriaReading(value, reading, step)}
                        onChange={control.change}
                        gestureAuthority={control.gestureAuthority}
                        min={min}
                        max={max}
                        step={step}
                        fineStep={fineStep}
                        defaultValue={defaultValue}
                        scale={scale}
                        bipolar={bipolar}
                        tone="mint"
                        dimmed={reason !== null}
                        aria-describedby={reasonId}
                    />
                )}
            </DeviceControlReason>
        </div>
    );
}
