import { type ReactElement, type ReactNode, useRef } from 'react';

import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { Row, Stack } from '#/components/layout';
import { LevelMeter } from '#/modules/Metering/presentations/views';
import { formatDecibels } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';

import { UNMEASURED_TITLE, usePeakHold } from './usePeakHold';

type MixerLevelReadoutProps = {
    /** `null` reads the master bus. */
    trackId: string | null;
    /** Names the channel in what the clip mark says. */
    channelName: string;
    control: ReactNode;
    value: ReactNode;
    /** Draws around the value, or around the over that has taken its place while `clipped`. */
    wrapValue?: (shown: ReactNode, clipped: boolean) => ReactNode;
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

type PeakMeterColumnProps = {
    trackId: string | null;
    channelName: string;
    clipDb: number | null;
    onClearClip: () => void;
};

/** The meter with its clip mark; the master bus shows a side each under the one mark. */
const PeakMeterColumn = ({ trackId, channelName, clipDb, onClearClip }: PeakMeterColumnProps): ReactElement => {
    const isMaster = trackId === null;

    return (
        <Stack className={cn('relative', isMaster ? 'w-3' : 'w-[5px]')}>
            {isMaster ? (
                <Row align="stretch" className="min-h-0 flex-1 gap-0.5">
                    <LevelMeter side="left" />
                    <LevelMeter side="right" />
                </Row>
            ) : (
                <LevelMeter trackId={trackId} />
            )}
            {clipDb === null ? null : (
                <button
                    type="button"
                    aria-label={`Clear clipping on ${channelName}`}
                    onClick={onClearClip}
                    className={cn(
                        'group absolute top-0 z-10 size-6 cursor-pointer outline-none',
                        isMaster ? '-left-[5.5px]' : '-left-[9px]'
                    )}
                >
                    <span
                        aria-hidden="true"
                        className="absolute top-0 left-2 size-[7px] border border-(--color-bg-well) bg-(--color-meter-clip-mark) group-focus-visible:outline-1 group-focus-visible:outline-offset-1 group-focus-visible:outline-ring forced-colors:border-0 forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none forced-colors:group-focus-visible:outline-[CanvasText]"
                    />
                </button>
            )}
            {/* The text stays the same while the over climbs, so it is announced once. */}
            <span role="status" className="sr-only">
                {clipDb === null ? '' : `${channelName} clipped`}
            </span>
        </Stack>
    );
};

export const MixerLevelReadout = ({
    trackId,
    channelName,
    control,
    value,
    wrapValue,
    marks,
    tightMarks = false,
    narrow = false,
    wide = false,
    clusterClassName,
    valueSize = 'md',
}: MixerLevelReadoutProps): ReactElement => {
    const rowRef = useRef<HTMLDivElement>(null);
    const { peakRef, peakDescriptionRef, peakDescriptionId, clipDb, reset } = usePeakHold(trackId);

    // The clip mark clears the peak and returns focus to the gain slider.
    const clearClipping = () => {
        rowRef.current?.querySelector<HTMLElement>('[role="slider"]')?.focus();
        reset();
    };

    const clipped = clipDb !== null;
    let shown = value;
    if (clipDb !== null) {
        shown = (
            <span className="whitespace-nowrap text-state-danger">
                {formatOver(clipDb, !narrow && (!marks || wide))}
            </span>
        );
    }
    if (wrapValue) {
        shown = wrapValue(shown, clipped);
    }

    return (
        <>
            <Row
                ref={rowRef}
                align="stretch"
                justify="center"
                className={cn('relative min-h-[70px] w-full flex-1 gap-[5px]', clusterClassName)}
            >
                <Stack className="w-[34px]">{control}</Stack>
                <PeakMeterColumn
                    trackId={trackId}
                    channelName={channelName}
                    clipDb={clipDb}
                    onClearClip={clearClipping}
                />
                {/* The centered control-and-meter group puts the meter's 24px hit area right of
                    center: 8px for one bar, 7.5px for the master bus's pair. This transparent
                    control covers it without changing the visuals. */}
                <button
                    ref={peakRef}
                    type="button"
                    aria-label={`Reset peak on ${channelName}`}
                    aria-describedby={peakDescriptionId}
                    title={UNMEASURED_TITLE}
                    onClick={reset}
                    className={cn(
                        'absolute inset-y-0 w-6 cursor-pointer outline-none focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid forced-colors:focus-visible:outline-[CanvasText]',
                        trackId === null ? 'left-[calc(50%+7.5px)]' : 'left-[calc(50%+8px)]'
                    )}
                />
                <span ref={peakDescriptionRef} id={peakDescriptionId} className="sr-only">
                    {UNMEASURED_TITLE}
                </span>
            </Row>
            {/* The line is as high as the value: an armed key overhangs it without moving what is under it. */}
            <Row justify="center" shrink={false} className={cn('h-3.5', tightMarks ? 'gap-0.5' : 'gap-[5px]')}>
                {marks}
                <MixerStripValue size={valueSize}>{shown}</MixerStripValue>
            </Row>
        </>
    );
};
