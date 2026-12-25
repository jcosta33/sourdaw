/** Runs the master display's canvas from the shared animation scheduler, with no React render per frame. */

import { type RefObject, useEffect, useId, useRef } from 'react';

import { getMasterAnalyser, getMasterPeakLevel } from '#/modules/AudioEngine/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { useThemeRevision } from '../hooks/useThemeRevision';

import { getMasterBars } from './masterBars';
import { createMasterDisplayCanvas, type MasterDisplayCanvas } from './masterDisplayCanvas';
import { createMasterDisplayFrames, type MasterDisplayFrames, type MasterSpectrum } from './masterDisplayFrames';

type MasterDisplayDrawing = {
    /** The box whose size the bars follow. */
    boxRef: RefObject<HTMLElement | null>;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** The first of the keys the bars stay clear of. */
    keyRef: RefObject<HTMLElement | null>;
    /** How high the bars may be; `null` draws none. */
    room: number | null;
    isSelected: boolean;
};

type Running = { canvas: MasterDisplayCanvas; frames: MasterDisplayFrames };

/** One buffer for as long as the display runs; it is made again only if the analyser's size changes. */
function createSpectrumReader(): () => MasterSpectrum | null {
    let spectrum: MasterSpectrum | null = null;
    return () => {
        const analyser: AnalyserNode | undefined = getMasterAnalyser();
        if (!analyser) {
            return null;
        }
        if (spectrum?.data.length !== analyser.frequencyBinCount) {
            spectrum = { data: new Uint8Array(analyser.frequencyBinCount), sampleRate: 0 };
        }
        spectrum.sampleRate = analyser.context.sampleRate;
        analyser.getByteFrequencyData(spectrum.data);
        return spectrum;
    };
}

function getDevicePixelRatio(): number {
    return window.devicePixelRatio || 1;
}

export function useMasterDisplayDrawing({ boxRef, canvasRef, keyRef, room, isSelected }: MasterDisplayDrawing): void {
    const schedulerId = useId();
    const themeRevision = useThemeRevision();
    const runningRef = useRef<Running | null>(null);
    const isSelectedRef = useRef(isSelected);

    useEffect(() => {
        const box = boxRef.current;
        const element = canvasRef.current;
        if (!box || !element || room === null) {
            return undefined;
        }
        const canvas = createMasterDisplayCanvas(element);
        if (!canvas) {
            return undefined;
        }

        const frames = createMasterDisplayFrames({
            readLevel: getMasterPeakLevel,
            readSpectrum: createSpectrumReader(),
            paint: canvas.paint,
            clear: canvas.clear,
        });
        runningRef.current = { canvas, frames };

        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
        const forcedColors = window.matchMedia('(forced-colors: active)');
        let density: MediaQueryList | null = null;

        const look = (): void => {
            canvas.look({ isSelected: isSelectedRef.current, isForcedColors: forcedColors.matches });
            frames.redraw();
        };
        const shape = (): void => {
            const bars = getMasterBars(keyRef.current?.offsetLeft ?? 0);
            canvas.shape({ bars, room, devicePixelRatio: getDevicePixelRatio() });
            frames.redraw();
        };
        const followDensity = (): void => {
            density?.removeEventListener('change', handleDensityChange);
            density = window.matchMedia(`(resolution: ${String(getDevicePixelRatio())}dppx)`);
            density.addEventListener('change', handleDensityChange);
        };
        function handleDensityChange(): void {
            shape();
            followDensity();
        }

        const observer = new ResizeObserver(shape);
        observer.observe(box);
        forcedColors.addEventListener('change', look);
        reducedMotion.addEventListener('change', frames.redraw);
        followDensity();
        look();
        shape();

        const id = `master-display-${schedulerId}`;
        animationScheduler.register(id, (frameTime) => {
            frames.step(frameTime, {
                isSelected: isSelectedRef.current,
                prefersReducedMotion: reducedMotion.matches,
                isHidden: document.hidden,
            });
        });

        return () => {
            animationScheduler.unregister(id);
            observer.disconnect();
            forcedColors.removeEventListener('change', look);
            reducedMotion.removeEventListener('change', frames.redraw);
            density?.removeEventListener('change', handleDensityChange);
            runningRef.current = null;
        };
    }, [boxRef, canvasRef, keyRef, room, schedulerId]);

    useEffect(() => {
        isSelectedRef.current = isSelected;
        const running = runningRef.current;
        if (!running) {
            return;
        }
        const isForcedColors = window.matchMedia('(forced-colors: active)').matches;
        running.canvas.look({ isSelected, isForcedColors });
        running.frames.redraw();
    }, [isSelected, themeRevision]);
}
