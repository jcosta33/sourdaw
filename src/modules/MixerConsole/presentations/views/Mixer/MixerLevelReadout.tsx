import { type ReactElement, type ReactNode, useRef } from 'react';

import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { Row, Stack } from '#/components/layout';
import { LevelMeter } from '#/modules/Metering/presentations/views';
import { formatDecibels } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';

import { UNMEASURED_TITLE, usePeakHold } from './usePeakHold';

type MixerLevelReadoutProps = {
    trackId: string | null;
    /** Names the channel in what the clip mark says. */
    channelName: string;
    control: ReactNode;
    value: ReactNode;
    /** What stands before the value, on its line. */
    marks?: ReactNode;
    /** Closes up the line while marks are drawn on it. */
    tightMarks?: boolean;
    /** A narrow strip's line has no room for the word after an over. */
    narrow?: boolean;
    /** A wide strip's line has room for the word after an over even with marks beside it. */
    wide?: boolean;
    clusterClassName?: string;
    valueSize?: 'sm' | 'md';
};

const formatOver = (db: number, withWord: boolean): string => {
    const amount = db === Number.POSITIVE_INFINITY ? '+∞' : `+${formatDecibels(db)}`;
    return withWord ? `${amount} over` : amount;
};

export const MixerLevelReadout = ({
    trackId,
    channelName,
    control,
    value,
    marks,
    tightMarks = false,
    narrow = false,
    wide = false,
    clusterClassName,
    valueSize = 'md',
}: MixerLevelReadoutProps): ReactElement => {
    const rowRef = useRef<HTMLDivElement>(null);
    const { columnRef, clipDb, reset } = usePeakHold(trackId);

    // The reset itself is the column's click, which this button's click bubbles into.
    const focusGainSlider = () => {
        rowRef.current?.querySelector<HTMLElement>('[role="slider"]')?.focus();
    };

    return (
        <>
            <Row
                ref={rowRef}
                align="stretch"
                justify="center"
                className={cn('min-h-[70px] w-full flex-1 gap-[5px]', clusterClassName)}
            >
                <Stack className="w-[34px]">{control}</Stack>
                {/* The pseudo-element widens the 5px column to a 24px click area that stays inside the strip
                    and clear of the fader's cap. */}
                <Stack
                    ref={columnRef}
                    onClick={reset}
                    title={UNMEASURED_TITLE}
                    className="relative w-[5px] cursor-pointer after:absolute after:inset-y-0 after:-left-[9px] after:w-6"
                >
                    <LevelMeter trackId={trackId} />
                    {clipDb === null ? null : (
                        <button
                            type="button"
                            aria-label={`Clear clipping on ${channelName}`}
                            onClick={focusGainSlider}
                            className="group absolute top-0 -left-[9px] z-10 size-6 cursor-pointer outline-none"
                        >
                            <span
                                aria-hidden="true"
                                className="absolute top-0 left-2 size-[7px] bg-(--color-meter-clip-mark) group-focus-visible:outline-1 group-focus-visible:outline-offset-1 group-focus-visible:outline-ring forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none forced-colors:group-focus-visible:outline-[CanvasText]"
                            />
                        </button>
                    )}
                    {/* The text stays the same while the over climbs, so it is announced once. */}
                    <span role="status" className="sr-only">
                        {clipDb === null ? '' : `${channelName} clipped`}
                    </span>
                </Stack>
            </Row>
            {/* The line is as high as the value: an armed key overhangs it without moving what is under it. */}
            <Row justify="center" shrink={false} className={cn('h-3.5', tightMarks ? 'gap-0.5' : 'gap-[5px]')}>
                {marks}
                <MixerStripValue size={valueSize}>
                    {clipDb === null ? (
                        value
                    ) : (
                        <span className="whitespace-nowrap text-state-danger">
                            {formatOver(clipDb, !narrow && (!marks || wide))}
                        </span>
                    )}
                </MixerStripValue>
            </Row>
        </>
    );
};
