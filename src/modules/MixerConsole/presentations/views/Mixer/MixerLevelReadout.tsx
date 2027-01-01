import { type ReactElement, type ReactNode, useRef } from 'react';

import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { Row, Stack } from '#/components/layout';
import { LevelMeter } from '#/modules/Metering/presentations/views';
import { formatDecibels } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';

import { type SilentWord } from '../../hooks/useSilentWord';

import { UNMEASURED_TITLE, usePeakHold } from './usePeakHold';

type MixerLevelReadoutProps = {
    /** `null` reads the master bus. */
    trackId: string | null;
    /** Set while the channel is not heard. */
    silent?: SilentWord;
    /** Names the channel in what the clip mark says. */
    channelName: string;
    control: ReactNode;
    value: ReactNode;
    /** Draws around the value, or around the over that has taken its place while `clipped`. */
    wrapValue?: (shown: ReactNode, clipped: boolean) => ReactNode;
    /** What hangs before the value without moving it. */
    marks?: ReactNode;
    /** A key that stands beside the value, the two centred together. */
    besideKey?: ReactNode;
    /** The row between the fader and the value, which a narrow strip keeps for its Arm key. */
    keyRow?: ReactNode;
    /** A narrow strip's line has no room for the word after an over, and its fader gives up height to the key row. */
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

/** The meter, or why there is nothing to meter; the master bus shows a side each. */
const ColumnReading = ({ trackId, silent }: { trackId: string | null; silent?: SilentWord }): ReactElement => {
    if (silent) {
        // Upright, read from the bottom up, and centred on the column it is wider than.
        return (
            <span
                id={silent.id}
                className={cn(
                    'absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rotate-180 [writing-mode:vertical-rl]',
                    'text-[11px] leading-[14px] whitespace-nowrap text-text-secondary'
                )}
            >
                {silent.word}
            </span>
        );
    }
    if (trackId === null) {
        return (
            <Row align="stretch" className="min-h-0 flex-1 gap-0.5">
                <LevelMeter side="left" />
                <LevelMeter side="right" />
            </Row>
        );
    }
    return <LevelMeter trackId={trackId} />;
};

type PeakMeterColumnProps = {
    trackId: string | null;
    channelName: string;
    silent?: SilentWord;
    clipDb: number | null;
    onClearClip: () => void;
};

/** The meter or its word, with the clip mark over either. */
const PeakMeterColumn = ({ trackId, channelName, silent, clipDb, onClearClip }: PeakMeterColumnProps): ReactElement => {
    const isMaster = trackId === null;

    return (
        <Stack className={cn('relative', isMaster ? 'w-3' : 'w-[5px]')}>
            <ColumnReading trackId={trackId} silent={silent} />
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

type StripValueLineProps = {
    children: ReactNode;
    marks?: ReactNode;
    besideKey?: ReactNode;
    size?: 'sm' | 'md';
};

/**
 * The value under a fader. Its marks hang off the number, so the numbers of all strips stand on one line. The
 * line is as high as the value: a key beside it overhangs without moving what is under it.
 */
export const StripValueLine = ({ children, marks, besideKey, size = 'md' }: StripValueLineProps): ReactElement => (
    <Row justify="center" shrink={false} className="mixer-value-line h-3.5 gap-[5px]">
        {besideKey}
        <span className="relative flex">
            {marks ? (
                <span className="absolute top-0 right-[calc(100%+4px)] flex h-3.5 items-center gap-0.5">{marks}</span>
            ) : null}
            <MixerStripValue size={size}>{children}</MixerStripValue>
        </span>
    </Row>
);

export const MixerLevelReadout = ({
    trackId,
    silent,
    channelName,
    control,
    value,
    wrapValue,
    marks,
    besideKey,
    keyRow,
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
                {formatOver(clipDb, !narrow && (wide || (!marks && !besideKey)))}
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
                className={cn(
                    'relative w-full flex-1 gap-[5px]',
                    narrow ? 'min-h-[47px]' : 'min-h-[70px]',
                    clusterClassName
                )}
            >
                <Stack className="w-[34px]">{control}</Stack>
                <PeakMeterColumn
                    trackId={trackId}
                    channelName={channelName}
                    silent={silent}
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
            {keyRow}
            <StripValueLine marks={marks} besideKey={besideKey} size={valueSize}>
                {shown}
            </StripValueLine>
        </>
    );
};
