import { type ReactElement } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type GestureAuthority } from '#/components/daw/RotaryKnob';

import { type CrustPatch } from '../../models/CrustPatch';

/** Writes one patch value. A transient write is a preview inside a gesture that has not ended. */
export type CrustSetParam = <TKey extends keyof CrustPatch>(
    key: TKey,
    value: CrustPatch[TKey],
    transient?: boolean
) => void;

/** What makes one drag of a knob one undo step and one automation pass. */
export type CrustKnobGestures = {
    authority: (key: keyof CrustPatch) => GestureAuthority;
    cancel: (key: keyof CrustPatch) => void;
};

/** The parameters that take any number. One that takes a set of values is chosen with keys instead. */
type CrustKnobParam = {
    [TKey in keyof CrustPatch]: number extends CrustPatch[TKey] ? TKey : never;
}[keyof CrustPatch];

/** A knob of the limiter view. With a dead reason it stays focusable, says why and writes nothing. */
export const CrustKnob = ({
    param,
    name,
    value,
    valueText,
    min,
    max,
    step,
    defaultValue,
    deadReason = null,
    setParam,
    gestures,
}: {
    param: CrustKnobParam;
    name: string;
    value: number;
    valueText: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    deadReason?: string | null;
    setParam: CrustSetParam;
    gestures: CrustKnobGestures;
}): ReactElement => {
    const isDead = deadReason !== null;

    return (
        <DeviceControlReason reason={deadReason}>
            {(reasonId) => (
                <DeviceKnob
                    size="panel"
                    tone="crust"
                    name={name}
                    value={value}
                    valueText={valueText}
                    min={min}
                    max={max}
                    step={step}
                    defaultValue={defaultValue}
                    disabled={isDead}
                    dimmed={isDead}
                    aria-describedby={reasonId}
                    gestureAuthority={gestures.authority(param)}
                    onGestureCancel={() => gestures.cancel(param)}
                    onChange={(next, transient) => setParam(param, next, transient)}
                />
            )}
        </DeviceControlReason>
    );
};
