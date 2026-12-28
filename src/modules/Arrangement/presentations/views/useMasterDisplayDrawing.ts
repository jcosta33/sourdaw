/** Runs the master display's canvas from the shared animation scheduler, with no React render per frame. */

import { type RefObject, useEffect, useId, useRef } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { isWindowHidden } from '#/utils/DOM/windowVisibility';

import { getMasterBars, getMasterBarsKeyLeft, type MasterKeyBox } from './masterBars';
import { createMasterDisplayCanvas, type MasterDisplayCanvas } from './masterDisplayCanvas';
import { createMasterDisplayFrames, type MasterDisplayFrames } from './masterDisplayFrames';
import { createMasterDisplaySource } from './masterDisplaySource';

type MasterDisplayDrawing = {
    /** The box whose size the bars follow. */
    boxRef: RefObject<HTMLElement | null>;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** The automation key, which the bars always stay clear of. */
    keyRef: RefObject<HTMLElement | null>;
    optionsKeyRef: RefObject<HTMLElement | null>;
    isOptionsKeyInSight: boolean;
    /** How high the bars may be; `null` draws none. */
    room: number | null;
    isSelected: boolean;
};

type Running = { canvas: MasterDisplayCanvas; frames: MasterDisplayFrames; shape: () => void };

function getDevicePixelRatio(): number {
    return window.devicePixelRatio || 1;
}

/** Calls `onChange` for every change of the screen's pixel ratio, until the returned function is called. */
function followDevicePixelRatio(onChange: () => void): () => void {
    let density: MediaQueryList;

    const follow = (): void => {
        density = window.matchMedia(`(resolution: ${String(getDevicePixelRatio())}dppx)`);
        density.addEventListener('change', handleChange);
    };
    function handleChange(): void {
        onChange();
        density.removeEventListener('change', handleChange);
        follow();
    }

    follow();
    return () => density.removeEventListener('change', handleChange);
}

function readKeyBox(key: HTMLElement | null): MasterKeyBox | null {
    if (!key) {
        return null;
    }
    return { left: key.offsetLeft, top: key.offsetTop, height: key.offsetHeight };
}

export function useMasterDisplayDrawing(drawing: MasterDisplayDrawing): void {
    const { boxRef, canvasRef, keyRef, optionsKeyRef, isOptionsKeyInSight, room, isSelected } = drawing;
    const schedulerId = useId();
    const themeRevision = useThemeRevision();
    const runningRef = useRef<Running | null>(null);
    const isSelectedRef = useRef(isSelected);
    const isOptionsKeyInSightRef = useRef(isOptionsKeyInSight);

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
            ...createMasterDisplaySource(),
            paint: canvas.paint,
            clear: canvas.clear,
        });
        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
        const forcedColors = window.matchMedia('(forced-colors: active)');

        const look = (): void => {
            canvas.look({ isSelected: isSelectedRef.current, isForcedColors: forcedColors.matches });
            frames.redraw(isWindowHidden());
        };
        const shape = (): void => {
            const keyLeft = getMasterBarsKeyLeft({
                automationKeyLeft: keyRef.current?.offsetLeft ?? 0,
                optionsKey: readKeyBox(isOptionsKeyInSightRef.current ? optionsKeyRef.current : null),
                barsTop: box.clientHeight - room,
            });
            canvas.shape({ bars: getMasterBars(keyLeft), room, devicePixelRatio: getDevicePixelRatio() });
            frames.redraw(isWindowHidden());
        };
        runningRef.current = { canvas, frames, shape };

        const observer = new ResizeObserver(shape);
        observer.observe(box);
        forcedColors.addEventListener('change', look);
        const stopFollowingDensity = followDevicePixelRatio(shape);
        look();
        shape();

        const id = `master-display-${schedulerId}`;
        animationScheduler.register(id, (frameTime) => {
            frames.step(frameTime, {
                isSelected: isSelectedRef.current,
                prefersReducedMotion: reducedMotion.matches,
                isHidden: isWindowHidden(),
            });
        });

        return () => {
            animationScheduler.unregister(id);
            observer.disconnect();
            forcedColors.removeEventListener('change', look);
            stopFollowingDensity();
            runningRef.current = null;
        };
    }, [boxRef, canvasRef, keyRef, optionsKeyRef, room, schedulerId]);

    useEffect(() => {
        if (isOptionsKeyInSightRef.current === isOptionsKeyInSight) {
            return;
        }
        isOptionsKeyInSightRef.current = isOptionsKeyInSight;
        runningRef.current?.shape();
    }, [isOptionsKeyInSight]);

    useEffect(() => {
        isSelectedRef.current = isSelected;
        const running = runningRef.current;
        if (!running) {
            return;
        }
        const isForcedColors = window.matchMedia('(forced-colors: active)').matches;
        running.canvas.look({ isSelected, isForcedColors });
        running.frames.redraw(isWindowHidden());
    }, [isSelected, themeRevision]);
}
