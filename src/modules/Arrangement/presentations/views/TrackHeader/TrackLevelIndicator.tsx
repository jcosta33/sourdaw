/**
 * TrackLevelIndicator — tiny per-track dB meter bar.
 *
 * A 3px-wide vertical bar rendered on Canvas that reads from the track's
 * AnalyserNode via `getTrackStripAnalyser()`. Color gradient goes from
 * transparent (silent) → blue (quiet) → green (normal) → yellow (warm) → red (hot).
 * Uses requestAnimationFrame with no React state updates for zero re-render cost.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { getTrackAnalyser } from '#/modules/AudioEngine/useCases';

type TrackLevelIndicatorProps = {
    trackId: string;
    height: number;
};

const BAR_WIDTH = 3;

// dB thresholds for color gradient
const DB_FLOOR = -60;
const DB_CEILING = 0;

const lerp = (alpha: number, buffer: number, time: number): string => {
    const r = Math.round(alpha + (buffer - alpha) * time);
    return r.toString();
};

const dbToColor = (db: number): string => {
    if (db <= DB_FLOOR) {
        return 'transparent';
    }
    const norm = Math.max(0, Math.min(1, (db - DB_FLOOR) / (DB_CEILING - DB_FLOOR)));

    if (norm < 0.3) {
        // Silent → green (fade in)
        const time = norm / 0.3;
        return `rgba(0, ${lerp(120, 204, time)}, ${lerp(40, 68, time)}, ${(time * 0.85).toFixed(2)})`;
    }
    if (norm < 0.65) {
        // Green → yellow
        const time = (norm - 0.3) / 0.35;
        return `rgb(${lerp(0, 204, time)}, ${lerp(204, 204, time)}, ${lerp(68, 0, time)})`;
    }
    if (norm < 0.85) {
        // Yellow → orange-red
        const time = (norm - 0.65) / 0.2;
        return `rgb(${lerp(204, 255, time)}, ${lerp(204, 51, time)}, 0)`;
    }
    // Hot red zone (above -3dB)
    const time = (norm - 0.85) / 0.15;
    return `rgb(255, ${lerp(51, 20, time)}, ${lerp(0, 10, time)})`;
};

const visibilityListeners = new Map<Element, (visible: boolean) => void>();
let visibilityObserver: IntersectionObserver | null = null;

const observeMeter = (canvas: HTMLCanvasElement, listener: (visible: boolean) => void): (() => void) => {
    if (typeof IntersectionObserver === 'undefined') {
        listener(true);
        return () => {};
    }
    if (!visibilityObserver) {
        const observer = new IntersectionObserver((entries) => {
            if (visibilityObserver !== observer) {
                return;
            }
            const latest = new Map(entries.map((entry) => [entry.target, entry.isIntersecting]));
            for (const [target, visible] of latest) {
                visibilityListeners.get(target)?.(visible);
            }
        });
        visibilityObserver = observer;
    }
    visibilityListeners.set(canvas, listener);
    visibilityObserver.observe(canvas);
    return () => {
        visibilityListeners.delete(canvas);
        visibilityObserver?.unobserve(canvas);
        if (visibilityListeners.size === 0) {
            visibilityObserver?.disconnect();
            visibilityObserver = null;
        }
    };
};

const startVisibleMeterFrames = (canvas: HTMLCanvasElement, draw: () => void, reset: () => void): (() => void) => {
    let rafId: number | null = null;
    let visible = false;
    let disposed = false;
    const frame = (): void => {
        draw();
        rafId = requestAnimationFrame(frame);
    };
    const update = (): void => {
        if (disposed) {
            return;
        }
        if (!visible || document.hidden) {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
                reset();
            }
            return;
        }
        if (rafId === null) {
            frame();
        }
    };
    const stopObserving = observeMeter(canvas, (nextVisible) => {
        visible = nextVisible;
        update();
    });
    document.addEventListener('visibilitychange', update);
    return () => {
        disposed = true;
        stopObserving();
        document.removeEventListener('visibilitychange', update);
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
        }
    };
};

export const TrackLevelIndicator = ({ trackId, height }: TrackLevelIndicatorProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        const dpr = window.devicePixelRatio || 1;
        canvas.width = BAR_WIDTH * dpr;
        canvas.height = height * dpr;
        ctx.scale(dpr, dpr);

        let smoothedDb = DB_FLOOR;
        // §185.x — reuse a single Float32Array across frames. The analyser's
        // fftSize can change over a node's lifetime, so reallocate only when
        // it actually does.
        let analyserData: Float32Array<ArrayBuffer> | null = null;

        const draw = (): void => {
            const analyser = getTrackAnalyser(trackId);
            let currentDb = DB_FLOOR;

            if (analyser) {
                if (!analyserData || analyserData.length !== analyser.fftSize) {
                    analyserData = new Float32Array(analyser.fftSize);
                }
                analyser.getFloatTimeDomainData(analyserData);

                // Compute RMS
                let sum = 0;
                for (let index = 0; index < analyserData.length; index++) {
                    sum += analyserData[index]! * analyserData[index]!;
                }
                const rms = Math.sqrt(sum / analyserData.length);
                currentDb = rms > 0 ? 20 * Math.log10(rms) : DB_FLOOR;
            }

            // Smooth: fast attack, slow release
            if (currentDb > smoothedDb) {
                smoothedDb = currentDb; // instant attack
            } else {
                smoothedDb += (currentDb - smoothedDb) * 0.08; // slow release
            }

            ctx.clearRect(0, 0, BAR_WIDTH, height);

            if (smoothedDb > DB_FLOOR + 1) {
                const norm = Math.max(0, Math.min(1, (smoothedDb - DB_FLOOR) / (DB_CEILING - DB_FLOOR)));
                const barH = norm * height;
                const y = height - barH;

                ctx.fillStyle = dbToColor(smoothedDb);
                ctx.beginPath();
                ctx.roundRect(0, y, BAR_WIDTH, barH, 1);
                ctx.fill();
            }
        };

        return startVisibleMeterFrames(canvas, draw, () => {
            smoothedDb = DB_FLOOR;
            ctx.clearRect(0, 0, BAR_WIDTH, height);
        });
    }, [trackId, height]);

    return (
        // A new target prevents queued intersection entries from reviving an old effect.
        <canvas
            key={`${trackId}:${height}`}
            ref={canvasRef}
            width={BAR_WIDTH}
            height={height}
            className="shrink-0 rounded-full"
            style={{ width: BAR_WIDTH, height }}
            aria-hidden="true"
        />
    );
};
