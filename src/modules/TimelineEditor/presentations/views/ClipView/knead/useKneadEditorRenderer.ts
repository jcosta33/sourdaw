import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';
import { type NoteBlob } from '#/modules/Knead/stores';

import { drawKneadCanvas } from '../../../renderers/knead/kneadCanvasRenderer';
import { readDevicePixelRatio } from '../../../renderers/waveform/waveformScene';

import { buildKneadBeatAxis, type KneadBeatAxisSource } from './kneadBeatAxis';
import { type KneadView } from './kneadEditorModel';

type KneadRenderOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    view: KneadView;
    blobs: readonly NoteBlob[];
    color: string;
    keyRoot: number;
    scaleName: string;
    beatSource: KneadBeatAxisSource;
};

/** A number that changes when the canvas gets its drawing back after losing it. */
function useRestoredRevision(canvasRef: RefObject<HTMLCanvasElement | null>): number {
    const [revision, setRevision] = useState(0);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const handleRestored = (): void => {
            setRevision((current) => current + 1);
        };
        canvas.addEventListener('contextrestored', handleRestored);
        return () => canvas.removeEventListener('contextrestored', handleRestored);
    }, [canvasRef]);

    return revision;
}

/** The display's pixel ratio, which changes when the window moves to another screen. */
function useDevicePixelRatio(): number {
    const [ratio, setRatio] = useState(readDevicePixelRatio);

    useEffect(() => {
        if (typeof window.matchMedia !== 'function') {
            return undefined;
        }
        // A query matches one ratio only, so each new ratio is watched with a new one.
        const query = window.matchMedia(`(resolution: ${String(ratio)}dppx)`);
        const handleChange = (): void => {
            setRatio(readDevicePixelRatio());
        };
        query.addEventListener('change', handleChange);
        return () => query.removeEventListener('change', handleChange);
    }, [ratio]);

    return ratio;
}

/** Paints when something it draws changes; nothing runs in between. */
export const useKneadEditorRenderer = (options: KneadRenderOptions): void => {
    const { canvasRef, view, blobs, color, keyRoot, scaleName, beatSource } = options;
    const { width, height, rowHeight, scrollLeft, scrollTop, pixelsPerSecond } = view;
    const { startSeconds, endSeconds } = view.window;
    const { clip, warpState, sourceDurationSeconds } = beatSource;
    const { tempo, changes } = beatSource.clock;
    const themeRevision = useThemeRevision();
    const fontRevision = useFontRevision();
    const restoredRevision = useRestoredRevision(canvasRef);
    const devicePixelRatio = useDevicePixelRatio();

    useLayoutEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) {
            return;
        }
        drawKneadCanvas(canvas, ctx, {
            view: {
                width,
                height,
                rowHeight,
                scrollLeft,
                scrollTop,
                pixelsPerSecond,
                window: { startSeconds, endSeconds },
            },
            blobs,
            // With no notes to show, the display carries a message that lines must not cross.
            showsNotes: blobs.length > 0,
            color,
            scale: { keyRoot, scaleName },
            beatAxis: buildKneadBeatAxis({ clip, warpState, sourceDurationSeconds, clock: { tempo, changes } }),
            devicePixelRatio,
        });
    }, [
        canvasRef,
        width,
        height,
        rowHeight,
        scrollLeft,
        scrollTop,
        pixelsPerSecond,
        startSeconds,
        endSeconds,
        blobs,
        color,
        keyRoot,
        scaleName,
        clip,
        warpState,
        sourceDurationSeconds,
        tempo,
        changes,
        themeRevision,
        fontRevision,
        restoredRevision,
        devicePixelRatio,
    ]);
};
