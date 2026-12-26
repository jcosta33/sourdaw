import { type CSSProperties, type ReactElement, useEffect, useRef, useState } from 'react';

import { getTrackPeakLevel, getMasterPeakLevel } from '#/modules/AudioEngine/useCases';
import { METER_CLIP_DB, METER_FLOOR_DB, METER_HOT_DB } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

type LevelMeterProps = {
    trackId: string | null;
};

const MIN_DB = METER_FLOOR_DB;
/** 0 dB, the top of the scale: the meter cannot draw above it. */
const FULL_SCALE_LINEAR = 1;

const linearToDb = (linear: number): number => {
    if (linear <= 0) {
        return MIN_DB;
    }
    return Math.max(MIN_DB, 20 * Math.log10(linear));
};

/** Where a level in dB sits on the scale, from the floor (0) to 0 dB (1). */
const toScaleShare = (db: number): number => Math.min(1, Math.max(0, (db - MIN_DB) / -MIN_DB));

const COLOUR_STEPS: CSSProperties & { '--meter-hot-from': string; '--meter-clip-from': string } = {
    '--meter-hot-from': `${toScaleShare(METER_HOT_DB) * 100}%`,
    '--meter-clip-from': `${toScaleShare(METER_CLIP_DB) * 100}%`,
};

export const LevelMeter = ({ trackId }: LevelMeterProps): ReactElement => {
    const [schedulerId] = useState(() => `meter-${crypto.randomUUID()}`);
    /** The `role="meter"` element, updated imperatively by the tick. */
    const meterRef = useRef<HTMLDivElement>(null);
    /** The colours, gaps and cover. Hidden while nobody measures, so `null` does not look like silence. */
    const barRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        let announcedText = '';
        let coveredText = '';

        /**
         * `aria-valuetext` is what a screen reader announces in place of `aria-valuenow`, so
         * "unavailable" can be said without leaving `role="meter"` non-conformant or asserting
         * a level nobody measured.
         */
        const announceMeterValue = (valueText: string, valueNow: number): void => {
            const meter = meterRef.current;
            if (announcedText === valueText || !meter) {
                return;
            }
            announcedText = valueText;
            meter.setAttribute('aria-valuetext', valueText);
            meter.setAttribute('aria-valuenow', valueNow.toFixed(1));
        };

        /** `null` removes the bar; a share paints it with that much still covered. */
        const paintBar = (covered: string | null): void => {
            const bar = barRef.current;
            const meter = meterRef.current;
            if (!bar || !meter) {
                return;
            }
            if (covered === null) {
                coveredText = '';
                if (!bar.hidden) {
                    bar.hidden = true;
                }
                return;
            }
            if (covered === coveredText) {
                return;
            }
            coveredText = covered;
            meter.style.setProperty('--meter-covered', covered);
            bar.hidden = false;
        };

        const tick = (currentTime: DOMHighResTimeStamp) => {
            const rawPeak = trackId ? getTrackPeakLevel(trackId, currentTime) : getMasterPeakLevel(currentTime);
            if (rawPeak === null) {
                // Master bus with no meter tap wired. A fully covered bar is the picture of
                // a genuinely silent mix, so draw no bar at all.
                paintBar(null);
                announceMeterValue('unavailable', MIN_DB);
                return;
            }
            // An infinite or over-scale reading is a full-scale clip, announced as measured.
            const trueDb = linearToDb(rawPeak);
            const peakDb = linearToDb(Math.min(rawPeak, FULL_SCALE_LINEAR));
            announceMeterValue(trueDb === Number.POSITIVE_INFINITY ? '+∞ dB' : `${trueDb.toFixed(1)} dB`, peakDb);
            paintBar(`${((1 - toScaleShare(peakDb)) * 100).toFixed(1)}%`);
        };

        animationScheduler.register(schedulerId, tick);

        return () => {
            animationScheduler.unregister(schedulerId);
        };
    }, [schedulerId, trackId]);

    return (
        <div
            ref={meterRef}
            className="relative h-full w-[5px] forced-colors:outline-1 forced-colors:outline-[CanvasText]"
            style={COLOUR_STEPS}
            role="meter"
            aria-label="Level meter"
            aria-valuemin={MIN_DB}
            aria-valuemax={0}
            // Pre-tick state: nothing has been measured, so the announced value is
            // "unavailable". The tick replaces both attributes from the first frame
            // that has a real level; `aria-valuenow` keeps `role="meter"`
            // conformant while `aria-valuetext` carries what is actually said.
            aria-valuenow={MIN_DB}
            aria-valuetext="unavailable"
        >
            {/* One element, from the top layer down: the cover, the gaps, the colour steps. A cover clipped
                as its own element leaves a sliver of colour at half-pixel positions. */}
            <div
                ref={barRef}
                hidden
                data-role="meter-bar"
                className="absolute inset-0 [background:linear-gradient(to_bottom,var(--color-meter-unlit)_var(--meter-covered,100%),transparent_0),repeating-linear-gradient(0deg,transparent_0_2px,var(--color-bg-well)_2px_3px),linear-gradient(to_top,var(--color-meter-safe)_var(--meter-hot-from),var(--color-meter-hot)_var(--meter-hot-from)_var(--meter-clip-from),var(--color-meter-clip)_var(--meter-clip-from))] forced-colors:[background:linear-gradient(to_bottom,Canvas_var(--meter-covered,100%),transparent_0),Highlight] forced-colors:forced-color-adjust-none"
            />
        </div>
    );
};
