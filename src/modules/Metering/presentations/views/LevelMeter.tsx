import { type CSSProperties, type ReactElement, type RefObject, useEffect, useRef, useState } from 'react';

import { getTrackPeakLevel, getMasterStereoPeak, VUMeter } from '#/modules/AudioEngine/useCases';
import { METER_CLIP_DB, METER_FLOOR_DB, METER_HOT_DB } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { withMinusSign } from '#/utils/withMinusSign';

/** A track's level, or one side of the master bus. */
type LevelMeterProps = { trackId: string; side?: never } | { trackId?: never; side: 'left' | 'right' };

const MIN_DB = METER_FLOOR_DB;
const PEAK_HOLD_DURATION_MS = 1500;
/** Linear amplitude fall per second after the hold expires (matches 0.02/frame at 60 Hz). */
const PEAK_HOLD_FALL_RATE_PER_SECOND = 1.2;
/** Cap per-frame elapsed time so hidden-tab pauses do not drop the held peak or VU layer in one jump. */
const MAX_FRAME_DELTA_MS = 100;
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

const METER_FILL_CLASS_NAME =
    'absolute inset-0 [background:linear-gradient(to_top,var(--color-meter-safe)_var(--meter-hot-from),var(--color-meter-hot)_var(--meter-hot-from)_var(--meter-clip-from),var(--color-meter-clip)_var(--meter-clip-from))] forced-colors:[background:Highlight] forced-colors:forced-color-adjust-none';
const METER_FILL_STYLE: CSSProperties = { clipPath: 'inset(var(--meter-covered, 100%) 0 0 0)' };
const METER_GAPS_CLASS_NAME =
    'absolute inset-0 [background:repeating-linear-gradient(0deg,transparent_0_2px,var(--color-bg-well)_2px_3px)] forced-colors:hidden';

type MeterRefs = {
    meter: RefObject<HTMLDivElement | null>;
    bar: RefObject<HTMLDivElement | null>;
    vu: RefObject<HTMLDivElement | null>;
    hold: RefObject<HTMLDivElement | null>;
};

type MeterPainters = {
    announceMeterValue: (valueText: string, valueNow: number) => void;
    paintBar: (covered: string | null) => void;
    paintVu: (covered: string) => void;
    paintHold: (top: string | null) => void;
};

function createMeterPainters({ meter: meterRef, bar: barRef, vu: vuRef, hold: holdRef }: MeterRefs): MeterPainters {
    let announcedText = '';
    let coveredText = '';
    let vuCoveredText = '';
    let holdTopText = '';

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

    /** The VU layer owns its local cover, so its ballistics never move the peak fill. */
    const paintVu = (covered: string): void => {
        const vu = vuRef.current;
        if (!vu || covered === vuCoveredText) {
            return;
        }
        vuCoveredText = covered;
        vu.style.setProperty('--meter-covered', covered);
    };

    /** `null` hides the hold line; a top share places it at the held level. */
    const paintHold = (top: string | null): void => {
        const hold = holdRef.current;
        if (!hold) {
            return;
        }
        if (top === null) {
            holdTopText = '';
            if (!hold.hidden) {
                hold.hidden = true;
            }
            return;
        }
        if (top === holdTopText && !hold.hidden) {
            return;
        }
        holdTopText = top;
        hold.style.setProperty('top', top);
        hold.hidden = false;
    };

    return { announceMeterValue, paintBar, paintVu, paintHold };
}

function useMeterFrame(source: LevelMeterProps, schedulerId: string, refs: MeterRefs): void {
    const { meter, bar, vu, hold } = refs;

    useEffect(() => {
        const readPeak = (frameTime: DOMHighResTimeStamp): number | null => {
            if (source.side === undefined) {
                return getTrackPeakLevel(source.trackId, frameTime);
            }
            return getMasterStereoPeak(frameTime)?.[source.side] ?? null;
        };
        const vuMeter = new VUMeter();
        const vuSample = new Float32Array(1);
        let heldPeak = 0;
        let heldPeakTime = 0;
        const { announceMeterValue, paintBar, paintVu, paintHold } = createMeterPainters({ meter, bar, vu, hold });

        const tick = (currentTime: DOMHighResTimeStamp, deltaMs: number) => {
            const rawPeak = readPeak(currentTime);
            if (rawPeak === null) {
                // Master bus with no meter tap wired. A fully covered bar is the picture of
                // a genuinely silent mix, so draw no bar at all.
                vuMeter.reset();
                vuSample[0] = 0;
                heldPeak = 0;
                heldPeakTime = 0;
                paintBar(null);
                paintVu('100.0%');
                paintHold(null);
                announceMeterValue('unavailable', MIN_DB);
                return;
            }
            // An infinite or over-scale reading is a full-scale clip, announced as measured.
            const trueDb = linearToDb(rawPeak);
            const peak = Math.min(rawPeak, FULL_SCALE_LINEAR);
            const peakDb = linearToDb(peak);
            const measured = withMinusSign(`${trueDb.toFixed(1)} dB`);
            announceMeterValue(trueDb === Number.POSITIVE_INFINITY ? '+∞ dB' : measured, peakDb);
            paintBar(`${((1 - toScaleShare(peakDb)) * 100).toFixed(1)}%`);

            const deltaSeconds = deltaMs > 0 ? Math.min(deltaMs, MAX_FRAME_DELTA_MS) / 1000 : 0;
            vuSample[0] = peak;
            const rms = vuMeter.update(vuSample, deltaSeconds);
            paintVu(`${((1 - toScaleShare(linearToDb(rms))) * 100).toFixed(1)}%`);

            if (peak >= heldPeak) {
                heldPeak = peak;
                heldPeakTime = currentTime;
            } else if (currentTime - heldPeakTime > PEAK_HOLD_DURATION_MS) {
                heldPeak = Math.max(0, heldPeak - PEAK_HOLD_FALL_RATE_PER_SECOND * deltaSeconds);
            }
            const holdShare = toScaleShare(linearToDb(heldPeak));
            paintHold(holdShare > 0 ? `${((1 - holdShare) * 100).toFixed(1)}%` : null);
        };

        animationScheduler.register(schedulerId, tick);

        return () => {
            animationScheduler.unregister(schedulerId);
        };
    }, [schedulerId, source.trackId, source.side, meter, bar, vu, hold]);
}

export const LevelMeter = (props: LevelMeterProps): ReactElement => {
    const [schedulerId] = useState(() => `meter-${crypto.randomUUID()}`);
    /** The `role="meter"` element, updated imperatively by the tick. */
    const meterRef = useRef<HTMLDivElement>(null);
    /** The VU, peak, gap and hold layers. Hidden while nobody measures, so `null` does not look like silence. */
    const barRef = useRef<HTMLDivElement>(null);
    /** The smoothed VU fill. Its own local `--meter-covered` keeps it independent of the peak cover. */
    const vuRef = useRef<HTMLDivElement>(null);
    /** The peak-hold line; its top position is the held level. */
    const holdRef = useRef<HTMLDivElement>(null);

    useMeterFrame(props, schedulerId, { meter: meterRef, bar: barRef, vu: vuRef, hold: holdRef });

    let name = 'Level meter';
    if (props.side !== undefined) {
        name = `Level meter, ${props.side}`;
    }

    return (
        <div
            ref={meterRef}
            className="relative h-full w-[5px] forced-colors:outline-1 forced-colors:outline-[CanvasText]"
            style={COLOUR_STEPS}
            role="meter"
            aria-label={name}
            aria-valuemin={MIN_DB}
            aria-valuemax={0}
            // Pre-tick state: nothing has been measured, so the announced value is
            // "unavailable". The tick replaces both attributes from the first frame
            // that has a real level; `aria-valuenow` keeps `role="meter"`
            // conformant while `aria-valuetext` carries what is actually said.
            aria-valuenow={MIN_DB}
            aria-valuetext="unavailable"
        >
            {/* Paint order: dim VU, bright peak, gaps, then the hold line. Both fills clip with
                `--meter-covered`; the VU layer sets its own local copy so its charge is visible
                above the current peak. */}
            <div
                ref={barRef}
                hidden
                data-role="meter-bar"
                className="absolute inset-0 bg-[var(--color-meter-unlit)] forced-colors:bg-[Canvas] forced-colors:forced-color-adjust-none"
            >
                <div
                    ref={vuRef}
                    data-role="meter-vu"
                    className={`${METER_FILL_CLASS_NAME} opacity-35`}
                    style={METER_FILL_STYLE}
                />
                <div data-role="meter-peak" className={METER_FILL_CLASS_NAME} style={METER_FILL_STYLE} />
                <div data-role="meter-gaps" className={METER_GAPS_CLASS_NAME} />
                <div
                    ref={holdRef}
                    hidden
                    data-role="meter-peak-hold"
                    className="absolute right-0 left-0 h-[1.5px] bg-[var(--color-meter-peakHold)]"
                />
            </div>
        </div>
    );
};
