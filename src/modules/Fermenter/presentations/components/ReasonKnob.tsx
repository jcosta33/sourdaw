import { type ComponentProps, type ReactElement } from 'react';

import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';

type DistributiveOmit<TObj, TKey extends PropertyKey> = TObj extends unknown ? Omit<TObj, TKey> : never;

type ReasonKnobProps = DistributiveOmit<
    ComponentProps<typeof DeviceKnob>,
    'size' | 'tone' | 'dimmed' | 'aria-describedby'
> & {
    /** Why the knob has no effect now, or null while it has one. */
    reason: string | null;
};

/** A knob that dims and says why while it has no effect, and can still be set. */
export const ReasonKnob = ({ reason, ...knobProps }: ReasonKnobProps): ReactElement => (
    <DeviceControlReason reason={reason}>
        {(reasonId) => (
            <DeviceKnob
                {...knobProps}
                dimmed={reason !== null}
                aria-describedby={reasonId}
                size="panel-sm"
                tone="fermenter"
            />
        )}
    </DeviceControlReason>
);
