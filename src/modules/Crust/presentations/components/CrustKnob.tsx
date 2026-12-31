import { type ReactElement } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { type CrustPatch } from '../../models/CrustPatch';

import { CrustTypedValue } from './CrustTypedValue';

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

/** A knob either takes a typed whole number through its printed value, or can be dead. */
type CrustKnobEntry = { typedEntry: true; deadReason?: never } | { typedEntry?: false; deadReason?: string | null };

/** A knob of the limiter view. With a dead reason it stays focusable, says why and writes nothing. */
export const CrustKnob = ({
    param,
    name,
    value,
    valueText,
    spokenText,
    min,
    max,
    step,
    fineStep,
    defaultValue,
    deadReason = null,
    typedEntry = false,
    setParam,
    gestures,
}: {
    param: CrustKnobParam;
    name: string;
    value: number;
    valueText: string;
    /** Said in place of `valueText` when the printed value rounds a fine step away. */
    spokenText?: string;
    min: number;
    max: number;
    step: number;
    fineStep?: number;
    defaultValue: number;
    setParam: CrustSetParam;
    gestures: CrustKnobGestures;
} & CrustKnobEntry): ReactElement => {
    const isDead = deadReason !== null;

    return (
        <DeviceControlReason reason={deadReason}>
            {(reasonId) => (
                // A dead knob shows no arc, so its ring takes the colour of the track it lies on.
                <div className={cn('contents', isDead && '[--part-color:var(--color-knob-track)]')}>
                    <DeviceKnob
                        size="panel"
                        name={name}
                        value={value}
                        valueText={valueText}
                        spokenText={spokenText}
                        min={min}
                        max={max}
                        step={step}
                        fineStep={fineStep}
                        defaultValue={defaultValue}
                        valueControl={
                            typedEntry ? (
                                <CrustTypedValue
                                    name={name}
                                    value={value}
                                    valueText={valueText}
                                    min={min}
                                    max={max}
                                    onType={(next) => setParam(param, next)}
                                />
                            ) : undefined
                        }
                        disabled={isDead}
                        dimmed={isDead}
                        aria-describedby={reasonId}
                        gestureAuthority={gestures.authority(param)}
                        onGestureCancel={() => gestures.cancel(param)}
                        onChange={(next, transient) => setParam(param, next, transient)}
                    />
                </div>
            )}
        </DeviceControlReason>
    );
};
