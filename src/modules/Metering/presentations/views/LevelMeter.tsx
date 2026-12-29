import { type ReactElement, useEffect, useRef, useState } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { getTrackPeakLevel, getMasterPeakLevel, VUMeter } from '#/modules/AudioEngine/useCases';
import { METER_CLIP_DB, METER_FLOOR_DB, METER_HOT_DB } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { cn } from '#/utils/Styles/cn';

import { screenDeviceRatio } from '../renderers/screenCanvas';
import { screenColor } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';

type LevelMeterProps = {
    trackId: string | null;
    height?: string;
    width?: string;
};

const DB_MARKS = [0, -6, -12, -24, -48] as const;
const MIN_DB = METER_FLOOR_DB;
const PEAK_HOLD_DURATION_MS = 1500;
const PEAK_HOLD_FALL_RATE = 0.02;
/** 0 dB, where `dbToPercent` reaches 100%: the meter cannot draw above it. */
const FULL_SCALE_LINEAR = 1;

const linearToDb = (linear: number): number => {
    if (linear <= 0) {
        return MIN_DB;
    }
    return Math.max(MIN_DB, 20 * Math.log10(linear));
};

const dbToPercent = (db: number): number => Math.max(0, Math.min(100, ((db - MIN_DB) / (0 - MIN_DB)) * 100));

/** Line height of a scale mark (`text-[11px] leading-none`): closer marks would collide. */
const DB_MARK_HEIGHT_PX = 11;
/** Vertical padding the label column had when its marks were in flow (`py-0.5`). */
const DB_LABEL_PADDING_PX = 4;
/** In-flow height of the label column: the marks are absolute, so the column needs a sizer. */
const DB_LABEL_COLUMN_HEIGHT_PX = DB_MARKS.length * DB_MARK_HEIGHT_PX + DB_LABEL_PADDING_PX;

type DbMarkPlacement = {
    db: number;
    topPercent: number;
    translate: string;
    visible: boolean;
};

/**
 * Places each scale mark centred on its dB height inside a column of `heightPx`.
 * Only the top mark (0 dB) is pushed down so it stays inside the column; a mark
 * whose drawn centre is within one line of the last visible mark's drawn centre
 * is hidden, not removed.
 */
const placeDbMarks = (heightPx: number): DbMarkPlacement[] => {
    let lastVisibleCentreY = Number.NEGATIVE_INFINITY;
    return DB_MARKS.map((db, index) => {
        const topPercent = 100 - dbToPercent(db);
        const y = (topPercent / 100) * heightPx;
        const isPushedDown = index === 0;
        const centreY = isPushedDown ? y + DB_MARK_HEIGHT_PX / 2 : y;
        const visible = centreY - lastVisibleCentreY >= DB_MARK_HEIGHT_PX;
        if (visible) {
            lastVisibleCentreY = centreY;
        }
        const translate = isPushedDown ? 'translateY(0)' : 'translateY(-50%)';
        return { db, topPercent, translate, visible };
    });
};

export const LevelMeter = ({ trackId, height = 'h-full', width = 'w-2' }: LevelMeterProps): ReactElement => {
    const [schedulerId] = useState(() => `meter-${crypto.randomUUID()}`);
    /** Height of the measured meter column, for placing the scale marks. Changes only on resize. */
    const [measuredHeight, setMeasuredHeight] = useState(0);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    /** The `role="meter"` element, updated imperatively alongside the canvas. */
    const meterRef = useRef<HTMLDivElement>(null);
    /** Last announced string, so the tick only touches the DOM when it changes. */
    const lastValueTextRef = useRef<string>('');
    const vuMeterRef = useRef(new VUMeter());
    const vuSampleRef = useRef<Float32Array>(new Float32Array(1));
    const peakHoldRef = useRef(0);
    const peakHoldTimeRef = useRef(0);
    /** Set by the main effect while it runs, so a theme switch can rebuild the gradient without restarting the meter. */
    const rebuildGradientRef = useRef<(() => void) | null>(null);
    const themeRevision = useThemeRevision();

    // A theme switch only changes the gradient colours. Rebuilding them here, rather
    // than rerunning the main effect, keeps the held peak, the VU state and the
    // scheduler registration as they are.
    useEffect(() => {
        rebuildGradientRef.current?.();
    }, [themeRevision]);

    useEffect(() => {
        const canvas = canvasRef.current;
        const container = containerRef.current;
        if (!canvas || !container) {
            return () => {};
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return () => {};
        }

        let w = container.clientWidth;
        let h = container.clientHeight;

        // §184.x — rebuild the meter gradient only when dimensions change,
        // not on every rAF tick. The stops are derived from fixed dB
        // thresholds and the screen palette.
        let meterGradient: CanvasGradient | null = null;
        const rebuildGradient = (): void => {
            const safe = screenColor.meterSafe();
            const hot = screenColor.meterHot();
            const clip = screenColor.meterClip();
            meterGradient = ctx.createLinearGradient(0, h, 0, 0);
            meterGradient.addColorStop(0, safe);
            meterGradient.addColorStop(Math.min(1, dbToPercent(METER_HOT_DB) / 100), safe);
            meterGradient.addColorStop(Math.min(1, dbToPercent(METER_HOT_DB) / 100 + 0.001), hot);
            meterGradient.addColorStop(Math.min(1, dbToPercent(METER_CLIP_DB) / 100), hot);
            meterGradient.addColorStop(Math.min(1, dbToPercent(METER_CLIP_DB) / 100 + 0.001), clip);
            meterGradient.addColorStop(1, clip);
        };
        rebuildGradient();
        rebuildGradientRef.current = rebuildGradient;

        const resizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                w = entry.contentRect.width;
                h = entry.contentRect.height;
                const ratio = screenDeviceRatio();
                canvas.width = w * ratio;
                canvas.height = h * ratio;
                ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
                rebuildGradient();
                setMeasuredHeight(h);
            }
        });
        resizeObserver.observe(container);

        const getMeterColor = (db: number): string => {
            if (db > METER_CLIP_DB) {
                return screenColor.meterClip();
            }
            if (db > METER_HOT_DB) {
                return screenColor.meterHot();
            }
            return screenColor.meterSafe();
        };

        vuMeterRef.current.reset();
        vuSampleRef.current[0] = 0;
        peakHoldRef.current = 0;
        peakHoldTimeRef.current = 0;

        /**
         * Keep the assistive-technology surface in step with the canvas. When
         * `aria-valuetext` is present it is what a screen reader announces in
         * place of `aria-valuenow`, so "unavailable" can be said without leaving
         * `role="meter"` non-conformant or asserting a level nobody measured.
         */
        const announceMeterValue = (valueText: string, valueNow: number): void => {
            if (lastValueTextRef.current === valueText) {
                return;
            }
            lastValueTextRef.current = valueText;
            const meter = meterRef.current;
            if (!meter) {
                return;
            }
            meter.setAttribute('aria-valuetext', valueText);
            meter.setAttribute('aria-valuenow', valueNow.toFixed(1));
        };

        const tick = (currentTime: DOMHighResTimeStamp, deltaMs: number) => {
            const rawPeak = trackId ? getTrackPeakLevel(trackId, currentTime) : getMasterPeakLevel(currentTime);
            if (rawPeak === null) {
                // Master bus with no meter tap wired: there is no level to paint.
                // The -∞ frame (bed, LED gaps, no fill) is the picture a
                // genuinely silent mix draws, so painting it here would tell a
                // user whose audio is playing that the master bus is dead. Leave
                // the canvas clear, and drop the carried state — the held peak and
                // the VU ballistics both describe a bus nobody is measuring any
                // more, and a retained VU charge would paint a partial RMS fill on
                // the first recovered frame.
                peakHoldRef.current = 0;
                peakHoldTimeRef.current = 0;
                vuMeterRef.current.reset();
                ctx.clearRect(0, 0, w, h);
                // Without this the visual and audible surfaces disagree: a sighted
                // user sees a blank meter while a screen reader is told a number.
                announceMeterValue('unavailable', MIN_DB);
                return;
            }
            // An infinite or over-scale reading is a full-scale clip. Clamped here
            // so the VU ballistics (Infinity decays to NaN) and the peak hold
            // (Infinity never falls) stay finite and recover when the signal does.
            const peak = Math.min(rawPeak, FULL_SCALE_LINEAR);
            const trueDb = linearToDb(rawPeak);
            const peakDb = linearToDb(peak);
            announceMeterValue(trueDb === Number.POSITIVE_INFINITY ? '+∞ dB' : `${trueDb.toFixed(1)} dB`, peakDb);
            vuSampleRef.current[0] = peak;
            const rawRms = vuMeterRef.current.update(vuSampleRef.current, Math.max(0, deltaMs) / 1000);
            if (peak >= peakHoldRef.current) {
                peakHoldRef.current = peak;
                peakHoldTimeRef.current = currentTime;
            } else if (currentTime - peakHoldTimeRef.current > PEAK_HOLD_DURATION_MS) {
                peakHoldRef.current = Math.max(0, peakHoldRef.current - PEAK_HOLD_FALL_RATE);
            }

            const holdDb = linearToDb(peakHoldRef.current);
            const peakPct = dbToPercent(peakDb);
            const rmsPct = dbToPercent(linearToDb(rawRms));
            const holdPct = dbToPercent(holdDb);

            ctx.clearRect(0, 0, w, h);

            if (h > 0 && w > 0) {
                // Bed background
                ctx.fillStyle = screenColor.bed();
                ctx.fillRect(0, 0, w, h);

                // Unlit segments: the whole column in the grid tone, so the
                // LED gaps below cut it into segments the level then lights.
                ctx.fillStyle = screenColor.grid();
                ctx.fillRect(0, 0, w, h);

                // §184.x — use cached gradient (rebuilt only on resize).
                // RMS — dimmer background fill
                const rmsY = h - (h * rmsPct) / 100;
                ctx.globalAlpha = 0.35;
                ctx.fillStyle = meterGradient!;
                ctx.fillRect(0, rmsY, w, h - rmsY);

                // Peak — bright fill
                const peakY = h - (h * peakPct) / 100;
                ctx.globalAlpha = 1.0;
                ctx.fillRect(0, peakY, w, h - peakY);

                // Segmented LED look — bed-coloured gaps every 4px
                ctx.globalAlpha = 1.0;
                ctx.fillStyle = screenColor.bed();
                for (let sy = 0; sy < h; sy += 4) {
                    ctx.fillRect(0, sy, w, 1);
                }

                // Peak hold indicator
                if (holdPct > 0) {
                    const holdY = Math.max(0, h - (h * holdPct) / 100 - 1.5);
                    ctx.fillStyle = getMeterColor(holdDb);
                    ctx.fillRect(0, holdY, w, 1.5);
                }
            }
        };

        animationScheduler.register(schedulerId, tick);

        return () => {
            animationScheduler.unregister(schedulerId);
            resizeObserver.disconnect();
            rebuildGradientRef.current = null;
        };
    }, [schedulerId, trackId]);

    return (
        <div
            ref={meterRef}
            className={cn('flex gap-1', height)}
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
            <div className="relative w-6 shrink-0 min-h-0 overflow-hidden">
                <div aria-hidden="true" style={{ height: `${DB_LABEL_COLUMN_HEIGHT_PX}px` }} />
                {placeDbMarks(measuredHeight).map(({ db, topPercent, translate, visible }) => (
                    <span
                        key={db}
                        className={cn(
                            'absolute right-0 text-[11px] leading-none text-muted-foreground text-right tabular-nums',
                            !visible && 'invisible'
                        )}
                        style={{ top: `${topPercent}%`, transform: translate }}
                    >
                        {db}
                    </span>
                ))}
            </div>

            <ScreenFrame ref={containerRef} className={width}>
                <canvas ref={canvasRef} className="absolute inset-0 block w-full h-full" />
            </ScreenFrame>
        </div>
    );
};
