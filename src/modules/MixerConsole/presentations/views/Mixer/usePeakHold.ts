import { type RefObject, useEffect, useId, useRef, useState } from 'react';

import { getTrackPeakLevel, getMasterPeakLevel } from '#/modules/AudioEngine/useCases';
import { formatDecibels, METER_FLOOR_DB } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { withMinusSign } from '#/utils/withMinusSign';

const MIN_DB = METER_FLOOR_DB;
export const UNMEASURED_TITLE = 'Peak n/a';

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
    return withMinusSign(formatDecibels(db <= MIN_DB ? Number.NEGATIVE_INFINITY : db));
};

/**
 * The over to show, to 0.1 dB, or `null` at or below 0.0 dB. The check is on the
 * unrounded value, so a real over below 0.05 dB still sets the mark and reads +0.0.
 */
const toClipDb = (db: number): number | null => {
    return db > 0 ? Math.round(db * 10) / 10 : null;
};

const writePeakText = (control: HTMLElement | null, description: HTMLElement | null, text: string): void => {
    if (control && control.title !== text) {
        control.title = text;
    }
    if (description && description.textContent !== text) {
        description.textContent = text;
    }
};

const peakTitle = (db: number): string => `Peak ${formatPeakDb(db)} dB. Click to reset`;

type PeakHold = {
    /** The button whose title and hidden description read the held peak. */
    peakRef: RefObject<HTMLButtonElement | null>;
    /** The visually hidden copy of the peak text that the button describes. */
    peakDescriptionRef: RefObject<HTMLSpanElement | null>;
    /** The id of that hidden description. */
    peakDescriptionId: string;
    /** The held over, or `null` while the peak has not read above 0.0 dB. */
    clipDb: number | null;
    reset: () => void;
};

/** Holds the highest peak of a track, or of the master bus for `null`, until it is reset. */
export function usePeakHold(trackId: string | null): PeakHold {
    const id = useId();
    const peakDescriptionId = useId();
    const peakRef = useRef<HTMLButtonElement>(null);
    const peakDescriptionRef = useRef<HTMLSpanElement>(null);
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
                writePeakText(peakRef.current, peakDescriptionRef.current, UNMEASURED_TITLE);
                setClipDb(null);
                return;
            }
            const db = linearToDb(rawPeak);

            if (db > maxPeakRef.current) {
                maxPeakRef.current = db;
                writePeakText(peakRef.current, peakDescriptionRef.current, peakTitle(db));
                setClipDb(toClipDb(db));
            }
        };

        animationScheduler.register(`peak-readout-${id}`, tick);

        return () => {
            animationScheduler.unregister(`peak-readout-${id}`);
        };
    }, [trackId, id]);

    const reset = () => {
        // MIN_DB here, not -Infinity, and the "-∞" write below is not a claim:
        // reset paints the floor itself, and the very next tick either overwrites
        // it with a louder reading or with "n/a". The MIN_DB latch is consistent
        // with the text it just wrote — a silent bus should keep showing "-∞".
        maxPeakRef.current = MIN_DB;
        writePeakText(peakRef.current, peakDescriptionRef.current, peakTitle(MIN_DB));
        setClipDb(null);
    };

    return { peakRef, peakDescriptionRef, peakDescriptionId, clipDb, reset };
}
