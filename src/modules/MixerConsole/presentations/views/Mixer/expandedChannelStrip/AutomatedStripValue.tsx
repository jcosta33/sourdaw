import { type ComponentProps, type ReactElement, type ReactNode, type RefObject, useLayoutEffect, useRef } from 'react';

import { AutomationMark } from '#/components/daw/AutomationMark';
import { type DrivenValueHandle } from '#/components/daw/drivenValueHandle';
import { PlayingMixerReading } from '#/modules/Transport/presentations/views';
import { cn } from '#/utils/Styles/cn';
import { withMinusSign } from '#/utils/withMinusSign';

type ReadingSource = Omit<ComponentProps<typeof PlayingMixerReading>, 'children' | 'onValue'>;

type Reading = Parameters<ComponentProps<typeof PlayingMixerReading>['children']>[0];

/** Says where the automated value is drawn on the control, beside the base value. */
const DRIVEN_LINE_NOTES: Record<ReadingSource['parameter'], string> = {
    gain: 'The fader follows the automated level; the line shows the base level.',
    pan: 'The knob follows the automated pan; the mark shows the base pan.',
};

/**
 * Where the sign starts: 4px past the number. Beside an armed key or a narrow strip's pan knob a long number
 * leaves less than that before the edge, so the sign stops short of it instead. The number's middle stands at
 * one place in each line, and the stop is measured from there.
 */
const SIGN_PLACES = {
    open: 'left-[calc(100%+4px)]',
    besideArmedKey: 'left-[clamp(100%,50%+18px,100%+4px)]',
    besidePanKnob: 'left-[clamp(100%,50%+10.5px,100%+4px)]',
} as const;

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
    signPlace: keyof typeof SIGN_PLACES;
};

type DrivenStripValueProps = StripValueProps & {
    parameter: ReadingSource['parameter'];
    reading: Reading;
    hasLiveCallbackRef: RefObject<boolean>;
};

function DrivenStripValue({
    parameter,
    reading,
    value,
    baseValue,
    followsPlaying,
    descriptionId,
    drivenValueRef,
    signPlace,
    hasLiveCallbackRef,
}: DrivenStripValueProps): ReactElement {
    let number = value;
    let label: string | undefined;
    let title: string | undefined;
    let description = '';
    let drivenValue: number | null = null;
    if (reading !== null) {
        drivenValue = reading.value;
        title = `Base ${parameter} ${baseValue}. ${DRIVEN_LINE_NOTES[parameter]}`;
        description = `Automation drives this ${parameter}. ${title}`;
        if (followsPlaying) {
            number = withMinusSign(reading.text);
            label = `Playing ${parameter}`;
        }
    }
    const role = label === undefined ? undefined : 'group';

    // A layout effect, so the control is drawn in the same frame as the number.
    useLayoutEffect(() => {
        const control = drivenValueRef.current;
        if (drivenValue === null) {
            hasLiveCallbackRef.current = false;
            control?.show(null);
            return;
        }
        if (!hasLiveCallbackRef.current) {
            control?.show(drivenValue);
        }
    }, [drivenValue, drivenValueRef, hasLiveCallbackRef]);

    useLayoutEffect(
        () => () => {
            hasLiveCallbackRef.current = false;
            drivenValueRef.current?.show(null);
        },
        [drivenValueRef, hasLiveCallbackRef]
    );

    return (
        <>
            {/* The sign hangs off the number, so the number stands where it does on any other strip. */}
            <span className="relative">
                <span className="mixer-strip-number" role={role} aria-label={label} title={title}>
                    {number}
                </span>
                {reading === null ? null : (
                    <AutomationMark
                        data-testid="automation-sign"
                        className={cn(
                            'pointer-events-none absolute top-1/2 size-1.5 -translate-y-1/2',
                            'text-automation-sign in-data-selected:text-automation-sign-selected',
                            'forced-colors:text-[CanvasText]',
                            SIGN_PLACES[signPlace]
                        )}
                        strokeWidth={4.8}
                    />
                )}
            </span>
            {/* It stays while empty, so the control never names a missing element. */}
            <span id={descriptionId} className="sr-only">
                {description}
            </span>
        </>
    );
}

/** A strip's number: what is playing while automation drives the control, else the value given. */
export const AutomatedStripValue = ({
    trackId,
    automationMode,
    parameter,
    ...stripValue
}: ReadingSource & StripValueProps): ReactElement => {
    const hasLiveCallbackRef = useRef(false);

    return (
        <PlayingMixerReading
            trackId={trackId}
            automationMode={automationMode}
            parameter={parameter}
            onValue={(liveValue) => {
                hasLiveCallbackRef.current = liveValue !== null;
                stripValue.drivenValueRef.current?.show(liveValue);
            }}
        >
            {(reading) => (
                <DrivenStripValue
                    {...stripValue}
                    parameter={parameter}
                    reading={reading}
                    hasLiveCallbackRef={hasLiveCallbackRef}
                />
            )}
        </PlayingMixerReading>
    );
};
