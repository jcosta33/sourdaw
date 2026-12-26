/**
 * Keeps a canvas current with what an analyser on the output reads. It reads and draws at most once a frame,
 * only while the picture can be seen, and draws nothing when silence follows silence.
 */
import { type RefObject, useEffect, useState } from 'react';

import { STALE_OUTPUT_MS } from './useOscillatorPicture';
import { watchCanvasSurroundings } from './watchCanvasSurroundings';

export type PictureSurface = {
    context: CanvasRenderingContext2D;
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
};

type TapPictureOptions<TSetting> = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    analyser: AnalyserNode | null;
    visible: boolean;
    /** Makes the reading of one analyser. It returns null where there is nothing to show. */
    reader: (analyser: AnalyserNode) => () => Float32Array | null;
    /** `reader` and `draw` are the same functions from one render to the next: a new one starts the picture over. */
    draw: (surface: PictureSurface, sound: Float32Array | null, setting: TSetting) => void;
    setting: TSetting;
};

/** A suspended context leaves its last samples in the analyser, so a clock that stands still is no sound. */
function watchClock(context: BaseAudioContext): (now: number) => boolean {
    let time = Number.NaN;
    let movedAt = 0;
    return (now) => {
        if (context.currentTime !== time) {
            time = context.currentTime;
            movedAt = now;
        }
        return now - movedAt < STALE_OUTPUT_MS;
    };
}

/** Fits the canvas to its box. Null while the box has no size. */
function fitCanvas(canvas: HTMLCanvasElement): Omit<PictureSurface, 'context'> | null {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) {
        return null;
    }

    // Setting a canvas's size clears it, so only a new size is set.
    const pixelRatio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * pixelRatio);
    const pixelHeight = Math.round(height * pixelRatio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
    }
    return { width, height, pixelRatio };
}

/** Returns whether the picture shows sound. */
export function useTapPicture<TSetting>(options: TapPictureOptions<TSetting>): boolean {
    const { canvasRef, analyser, visible, reader, draw, setting } = options;
    const [sounding, setSounding] = useState(false);

    useEffect(() => {
        const canvas = canvasRef.current;
        const context = canvas?.getContext('2d');
        if (!visible || !canvas || !context) {
            return undefined;
        }

        const read = analyser ? reader(analyser) : null;
        const runs = analyser ? watchClock(analyser.context) : null;
        let frame: number | null = null;
        /** True until the canvas holds the current size and theme. */
        let outdated = true;
        let showsSound = false;

        const paint = (sound: Float32Array | null): void => {
            const size = fitCanvas(canvas);
            if (size) {
                draw({ context, ...size }, sound, setting);
                outdated = false;
                showsSound = sound !== null;
            }
        };

        function tick(now: number): void {
            frame = null;
            const sound = read && runs?.(now) ? read() : null;
            if (sound || showsSound || outdated) {
                paint(sound);
                setSounding(sound !== null);
            }
            if (read) {
                request();
            }
        }

        function request(): void {
            frame ??= requestAnimationFrame(tick);
        }

        const stopWatching = watchCanvasSurroundings(canvas, () => {
            outdated = true;
            request();
        });
        request();

        return () => {
            stopWatching();
            if (frame !== null) {
                cancelAnimationFrame(frame);
            }
            setSounding(false);
        };
    }, [canvasRef, analyser, visible, reader, draw, setting]);

    return sounding;
}
