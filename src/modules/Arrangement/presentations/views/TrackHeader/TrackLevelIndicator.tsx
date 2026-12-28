/**
 * TrackLevelIndicator — tiny per-track dB meter bar.
 *
 * A 3px-wide stepped meter drawn on Canvas from the track's AnalyserNode: green, then amber, then
 * red by position on the scale, with the steps above the level left faintly visible. Uses
 * requestAnimationFrame with no React state updates for zero re-render cost.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { getTrackAnalyser } from '#/modules/AudioEngine/useCases';
import { isWindowHidden, subscribeWindowHidden } from '#/utils/DOM/windowVisibility';
import { resolveToken } from '#/utils/UI/resolveToken';

type TrackLevelIndicatorProps = {
    trackId: string;
    height: number;
};

const BAR_WIDTH = 3;

// dB thresholds for color gradient
const DB_FLOOR = -60;
const DB_CEILING = 0;

/** A step is this many pixels of light and one pixel of the dark line above it. */
const STEP_PITCH = 3;

/** The lit colours, bottom to top, fixed for the life of one theme. */
const createLitScale = (ctx: CanvasRenderingContext2D, height: number): CanvasGradient => {
    const safe = resolveToken('--color-meter-safe', '#5f9c74');
    const hot = resolveToken('--color-meter-hot', '#cda75a');
    const clip = resolveToken('--color-meter-clip', '#c4574a');

    const scale = ctx.createLinearGradient(0, height, 0, 0);
    scale.addColorStop(0.62, safe);
    scale.addColorStop(0.76, hot);
    scale.addColorStop(0.86, hot);
    scale.addColorStop(0.94, clip);
    return scale;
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
        if (!visible || isWindowHidden()) {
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
    const stopFollowingVisibility = subscribeWindowHidden(update);
    return () => {
        disposed = true;
        stopObserving();
        stopFollowingVisibility();
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
        }
    };
};

export const TrackLevelIndicator = ({ trackId, height }: TrackLevelIndicatorProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const themeRevision = useThemeRevision();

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

        const litScale = createLitScale(ctx, height);
        const unlitInk = resolveToken('--color-meter-unlit', 'rgba(6, 5, 5, 0.88)');
        const stepLineInk = resolveToken('--color-bg-well', '#040303');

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

            const norm = Math.max(0, Math.min(1, (smoothedDb - DB_FLOOR) / (DB_CEILING - DB_FLOOR)));

            ctx.clearRect(0, 0, BAR_WIDTH, height);
            ctx.fillStyle = litScale;
            ctx.fillRect(0, 0, BAR_WIDTH, height);
            ctx.fillStyle = unlitInk;
            ctx.fillRect(0, 0, BAR_WIDTH, height * (1 - norm));
            ctx.fillStyle = stepLineInk;
            for (let line = height - STEP_PITCH; line >= 0; line -= STEP_PITCH) {
                ctx.fillRect(0, line, BAR_WIDTH, 1);
            }
        };

        return startVisibleMeterFrames(canvas, draw, () => {
            smoothedDb = DB_FLOOR;
            ctx.clearRect(0, 0, BAR_WIDTH, height);
        });
    }, [trackId, height, themeRevision]);

    return (
        // A new target prevents queued intersection entries from reviving an old effect.
        <canvas
            key={`${trackId}:${height}:${themeRevision}`}
            ref={canvasRef}
            width={BAR_WIDTH}
            height={height}
            className="shrink-0"
            style={{ width: BAR_WIDTH, height }}
            aria-hidden="true"
        />
    );
};
