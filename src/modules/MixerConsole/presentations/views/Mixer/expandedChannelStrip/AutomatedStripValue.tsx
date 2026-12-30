import { type ComponentProps, type ReactElement, type ReactNode } from 'react';

import { AutomationMark } from '#/components/daw/AutomationMark';
import { PlayingMixerReading } from '#/modules/Transport/presentations/views';

type ReadingSource = Omit<ComponentProps<typeof PlayingMixerReading>, 'children'>;

type StripValueProps = {
    /** What stands in the number's place unless the playing value takes it. */
    value: ReactNode;
    /** The set value with its unit, for the tooltip and the description while automation drives it. */
    baseValue: string;
    followsPlaying: boolean;
    /** The id the control names as its description. */
    descriptionId: string;
};

type DrivenStripValueProps = StripValueProps & {
    parameter: ReadingSource['parameter'];
    reading: string | null;
};

function DrivenStripValue({
    parameter,
    reading,
    value,
    baseValue,
    followsPlaying,
    descriptionId,
}: DrivenStripValueProps): ReactElement {
    let number = value;
    let label: string | undefined;
    let title: string | undefined;
    let description = '';
    if (reading !== null) {
        title = `Base ${parameter} ${baseValue}`;
        description = `Automation drives this ${parameter}. ${title}`;
        if (followsPlaying) {
            number = reading;
            label = `Playing ${parameter}`;
        }
    }
    const role = label === undefined ? undefined : 'group';

    return (
        <>
            {/* The sign hangs off the number, so the number stands where it does on any other strip. */}
            <span className="relative">
                <span role={role} aria-label={label} title={title}>{number}</span>
                {reading === null ? null : (
                    <AutomationMark
                        data-testid="automation-sign"
                        className="pointer-events-none absolute top-1/2 left-full size-2 -translate-y-1/2 text-text-tertiary forced-colors:text-[CanvasText]"
                        strokeWidth={2.4}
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
