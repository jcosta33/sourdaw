import { type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { Row, Stack } from '#/components/layout';
import { getTrackPeakLevel, getMasterPeakLevel } from '#/modules/AudioEngine/useCases';
import { LevelMeter } from '#/modules/Metering/presentations/views';
import { formatDecibels, METER_FLOOR_DB } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { cn } from '#/utils/Styles/cn';

type MixerLevelReadoutProps = {
    trackId: string | null;
    control: ReactNode;
    value: ReactNode;
    /** What stands before the value, on its line. */
    marks?: ReactNode;
    clusterClassName?: string;
    valueSize?: 'sm' | 'md';
};

const MIN_DB = METER_FLOOR_DB;
const UNMEASURED_TITLE = 'Peak n/a';

const linearToDb = (linear: number): number => {
    if (linear <= 0) {
        return MIN_DB;
    }
    return Math.max(MIN_DB, 20 * Math.log10(linear));
};

const formatPeakDb = (db: number): string => {
    if (db === Number.POSITIVE_INFINITY) {
        return '+∞';
    }
    return formatDecibels(db <= MIN_DB ? Number.NEGATIVE_INFINITY : db);
};

const formatOver = (db: number, withWord: boolean): string => {
    const amount = db === Number.POSITIVE_INFINITY ? '+∞' : `+${formatDecibels(db)}`;
    return withWord ? `${amount} over` : amount;
};

/** The over to show, to 0.1 dB, or `null` when the peak does not read above 0.0. */
const toClipDb = (db: number): number | null => {
    const rounded = Math.round(db * 10) / 10;
    return rounded > 0 ? rounded : null;
};

const writePeakTitle = (column: HTMLElement | null, title: string): void => {
    if (column && column.title !== title) {
        column.title = title;
    }
};

const peakTitle = (db: number): string => `Peak ${formatPeakDb(db)} dB. Click to reset`;

export const MixerLevelReadout = ({
    trackId,
    control,
    value,
    marks,
    clusterClassName,
    valueSize = 'md',
}: MixerLevelReadoutProps): ReactElement => {
    const id = useId();
    const rowRef = useRef<HTMLDivElement>(null);
    const columnRef = useRef<HTMLDivElement>(null);
    const [clipDb, setClipDb] = useState<number | null>(null);
    /**
     * Peak-hold latch. The hold is only written when a sample beats it, so the
     * floor must sit *below* every value `linearToDb` can return — including
     * `MIN_DB` itself, which is what silence maps to. Parking it at `MIN_DB`
     * makes `-60 > -60` false and freezes whatever text was there through every
     * silent frame, which is how a live but idle bus kept reading "n/a".
     */
    const maxPeakRef = useRef<number>(Number.NEGATIVE_INFINITY);

    useEffect(() => {
        const tick = (frameTime: DOMHighResTimeStamp) => {
            const rawPeak = trackId ? getTrackPeakLevel(trackId, frameTime) : getMasterPeakLevel(frameTime);
            if (rawPeak === null) {
                // Master bus with no meter tap wired. "-∞" is the readout for a
                // bus that was measured and found silent; printing it here claims
                // a measurement nobody took, and any peak held from before the
                // tap went away is stale. Say the level is unavailable instead.
                //
                // The floor is -Infinity, not MIN_DB: silence maps to MIN_DB, so
                // a MIN_DB floor loses the `db > max` test on the first recovered
                // frame of an idle bus and leaves "n/a" on screen over a meter
                // that is up and measuring correctly.
                maxPeakRef.current = Number.NEGATIVE_INFINITY;
                writePeakTitle(columnRef.current, UNMEASURED_TITLE);
                setClipDb(null);
                return;
            }
            const db = linearToDb(rawPeak);

            if (db > maxPeakRef.current) {
                maxPeakRef.current = db;
                writePeakTitle(columnRef.current, peakTitle(db));
                setClipDb(toClipDb(db));
            }
        };

        animationScheduler.register(`peak-readout-${id}`, tick);

        return () => {
            animationScheduler.unregister(`peak-readout-${id}`);
        };
    }, [trackId, id]);

    const handleReset = () => {
        // MIN_DB here, not -Infinity, and the "-∞" write below is not a claim:
        // reset paints the floor itself, and the very next tick either overwrites
        // it with a louder reading or with "n/a". The MIN_DB latch is consistent
        // with the text it just wrote — a silent bus should keep showing "-∞".
        maxPeakRef.current = MIN_DB;
        writePeakTitle(columnRef.current, peakTitle(MIN_DB));
        setClipDb(null);
    };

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
                {/* The pseudo-element widens the 5px column to a 24px click area, away from the fader. */}
                <Stack
                    ref={columnRef}
                    onClick={handleReset}
                    title={UNMEASURED_TITLE}
                    className="relative w-[5px] cursor-pointer after:absolute after:inset-y-0 after:-left-px after:w-6"
                >
                    <LevelMeter trackId={trackId} />
                    {clipDb === null ? null : (
                        <button
                            type="button"
                            aria-label="Clear clipping"
                            onClick={focusGainSlider}
                            className="group absolute top-0 -left-px z-10 size-6 cursor-pointer outline-none"
                        >
                            <span
                                aria-hidden="true"
                                className="absolute top-0 left-0 size-[7px] bg-(--color-meter-clip-mark) group-focus-visible:outline-1 group-focus-visible:outline-offset-1 group-focus-visible:outline-ring forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none"
                            />
                        </button>
                    )}
                    {/* The text stays the same while the over climbs, so it is announced once. */}
                    <span role="status" className="sr-only">
                        {clipDb === null ? '' : 'Clipped'}
                    </span>
                </Stack>
            </Row>
            {/* The line is as high as the value: an armed key overhangs it without moving what is under it. */}
            <Row justify="center" shrink={false} className="h-3.5 gap-[5px]">
                {marks}
                <MixerStripValue size={valueSize}>
                    {clipDb === null ? value : <span className="text-state-danger">{formatOver(clipDb, !marks)}</span>}
                </MixerStripValue>
            </Row>
        </>
    );
};
