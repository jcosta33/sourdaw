import { type ComponentProps, type ReactElement, type ReactNode, type RefObject, useLayoutEffect } from 'react';

import { AutomationMark } from '#/components/daw/AutomationMark';
import { type DrivenValueHandle } from '#/components/daw/drivenValueHandle';
import { PlayingMixerReading } from '#/modules/Transport/presentations/views';
import { cn } from '#/utils/Styles/cn';

type ReadingSource = Omit<ComponentProps<typeof PlayingMixerReading>, 'children'>;

type Reading = Parameters<ComponentProps<typeof PlayingMixerReading>['children']>[0];

type StripValueProps = {
    /** What stands in the number's place unless the playing value takes it. */
    value: ReactNode;
    /** The set value with its unit, for the tooltip and the description while automation drives it. */
    baseValue: string;
    followsPlaying: boolean;
    /** The id the control names as its description. */
    descriptionId: string;
    /** The control beside the number, told the value playing. */
    drivenValueRef: RefObject<DrivenValueHandle | null>;
};

type DrivenStripValueProps = StripValueProps & {
    parameter: ReadingSource['parameter'];
    reading: Reading;
};

function DrivenStripValue({
    parameter,
    reading,
    value,
    baseValue,
    followsPlaying,
    descriptionId,
    drivenValueRef,
}: DrivenStripValueProps): ReactElement {
    let number = value;
    let label: string | undefined;
    let title: string | undefined;
    let description = '';
    let drivenValue: number | null = null;
    if (reading !== null) {
        drivenValue = reading.value;
        title = `Base ${parameter} ${baseValue}`;
        description = `Automation drives this ${parameter}. ${title}`;
        if (followsPlaying) {
            number = reading.text;
            label = `Playing ${parameter}`;
        }
    }
    const role = label === undefined ? undefined : 'group';

    // A layout effect, so the control is drawn in the same frame as the number.
    useLayoutEffect(() => {
        const control = drivenValueRef.current;
        control?.show(drivenValue);
        return () => control?.show(null);
    }, [drivenValue, drivenValueRef]);

    return (
        <>
            {/* The sign hangs off the number. The margin steps both aside, so the narrowest strip fits the gap. */}
            <span className={cn('relative', reading !== null && 'mr-[3px]')}>
                <span role={role} aria-label={label} title={title}>{number}</span>
                {reading === null ? null : (
                    <AutomationMark
                        data-testid="automation-sign"
                        className="pointer-events-none absolute top-1/2 left-full ml-[1.5px] size-2 -translate-y-1/2 text-text-tertiary forced-colors:text-[CanvasText]"
                        strokeWidth={3.6}
                    />
                )}
            </span>
            {/* It stays while empty, so the control never names a missing element. */}
            <span id={descriptionId} className="sr-only">{description}</span>
        </>
    );
}

/** A strip's number: what is playing while automation drives the control, else the value given. */
export const AutomatedStripValue = ({
    trackId,
    automationMode,
    parameter,
    ...stripValue
}: ReadingSource & StripValueProps): ReactElement => (
    <PlayingMixerReading trackId={trackId} automationMode={automationMode} parameter={parameter}>
        {(reading) => <DrivenStripValue {...stripValue} parameter={parameter} reading={reading} />}
    </PlayingMixerReading>
);
