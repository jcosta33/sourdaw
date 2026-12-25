/**
 * Keeps the oscillator picture's canvas current: the calculated lines of a patch, or the latest pieces of the
 * instrument's own output. Everything is worked out and drawn at most once a frame, and only while the
 * picture can be seen.
 */
import { type RefObject, useEffect, useRef } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

import {
    fermenterWaveLines,
    type FermenterWaveLinesPatch,
    LINE_COUNT,
    scaledTogether,
    waveLinesLayout,
} from '../../models/FermenterWaveLines';
import { fermenterTelemetry } from '../../stores/fermenterTelemetryStore';
import { drawOscillatorLines } from '../renderers/drawOscillatorLines';

/**
 * The engine sends a piece about every 43 ms while it runs. After this long without one it is asleep or
 * stopped, and the pieces it sent last are no longer what is sounding.
 */
export const STALE_OUTPUT_MS = 500;

const FORCED_COLORS_QUERY = '(forced-colors: active)';
const SILENCE = new Float32Array(2);

type OscillatorPictureOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    deviceId: string;
    engine: number;
    /** What the lines are calculated from, or null where the picture shows real output. */
    patch: FermenterWaveLinesPatch | null;
    visible: boolean;
    /** False while there is no canvas, because there is nothing to show. */
    available: boolean;
};

/** The pieces of output received, oldest first, and a number that moves with every change to them. */
type Pieces = { list: readonly Float32Array[]; revision: number };

/**
 * The newest pieces, one for each line the picture has room for, newest in front, with flat lines where there
 * have not been so many. A short picture takes the newest ones, so that each piece still travels back line by line.
 */
function outputLines(pieces: readonly Float32Array[], count: number): Float32Array[] {
    const newest = pieces.slice(-count);
    const missing = Array.from({ length: count - newest.length }, () => SILENCE);
    return scaledTogether([...missing, ...newest]);
}

/** Setting a canvas's size clears it, so only a new size is set. */
function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number): void {
    if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
    }
}

function readColors(): { ground: string; stroke: string; fade: boolean } {
    if (window.matchMedia(FORCED_COLORS_QUERY).matches) {
        return { ground: 'Canvas', stroke: 'CanvasText', fade: false };
    }
    return {
        ground: resolveToken('--color-screen', 'Canvas'),
        stroke: resolveToken('--color-device-fermenter', 'CanvasText'),
        fade: true,
    };
}

/** Calls back whenever the canvas needs drawing again for a reason outside the patch and the output. */
function watchSurroundings(canvas: HTMLCanvasElement, redraw: () => void): () => void {
    const size = new ResizeObserver(redraw);
    size.observe(canvas);
    const theme = new MutationObserver(redraw);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    const forcedColors = window.matchMedia(FORCED_COLORS_QUERY);
    forcedColors.addEventListener('change', redraw);

    // A query names one pixel ratio, so each change is watched for from the new ratio.
    let density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    function onDensityChange(): void {
        density.removeEventListener('change', onDensityChange);
        density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        density.addEventListener('change', onDensityChange);
        redraw();
    }
    density.addEventListener('change', onDensityChange);

    return () => {
        size.disconnect();
        theme.disconnect();
        forcedColors.removeEventListener('change', redraw);
        density.removeEventListener('change', onDensityChange);
    };
}

export function useOscillatorPicture({
    canvasRef,
    deviceId,
    engine,
    patch,
    visible,
    available,
}: OscillatorPictureOptions): void {
    const patchKey = patch ? JSON.stringify(patch) : null;
    const patchRef = useRef({ patch, key: patchKey });
    const piecesRef = useRef<Pieces>({ list: [], revision: 0 });
    const requestRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        const context = canvas?.getContext('2d');
        if (!visible || !available || !canvas || !context) {
            return undefined;
        }

        let frame: number | null = null;
        let calculated: { key: string; lines: readonly Float32Array[] } | null = null;
        let drawn: string | null = null;

        function linesFor(current: FermenterWaveLinesPatch, key: string): readonly Float32Array[] {
            if (calculated?.key !== key) {
                const result = fermenterWaveLines(current);
                calculated = { key, lines: result.kind === 'calculated' ? result.lines : [] };
            }
            return calculated.lines;
        }

        function paint(target: HTMLCanvasElement, surface: CanvasRenderingContext2D): void {
            frame = null;
            const width = target.clientWidth;
            const height = target.clientHeight;
            if (width === 0 || height === 0) {
                return;
            }

            const pixelRatio = window.devicePixelRatio || 1;
            const colors = readColors();
            const current = patchRef.current;
            const content = current.key ?? `output ${piecesRef.current.revision}`;
            const picture = JSON.stringify([width, height, pixelRatio, colors, content]);
            if (picture === drawn) {
                return;
            }
            drawn = picture;

            sizeCanvas(target, Math.round(width * pixelRatio), Math.round(height * pixelRatio));

            let lines;
            if (current.patch && current.key !== null) {
                lines = linesFor(current.patch, current.key);
            } else {
                lines = outputLines(piecesRef.current.list, waveLinesLayout(height).count);
            }
            drawOscillatorLines(surface, { width, height, pixelRatio, lines, ...colors });
        }

        const request = (): void => {
            frame ??= requestAnimationFrame(() => paint(canvas, context));
        };
        requestRef.current = request;
        const stopWatching = watchSurroundings(canvas, request);
        request();

        return () => {
            requestRef.current = null;
            stopWatching();
            if (frame !== null) {
                cancelAnimationFrame(frame);
            }
        };
    }, [canvasRef, visible, available]);

    useEffect(() => {
        const previousKey = patchRef.current.key;
        patchRef.current = { patch, key: patchKey };
        if (patchKey !== previousKey) {
            requestRef.current?.();
        }
    }, [patch, patchKey]);

    useOutputPieces({ deviceId, engine, taking: patch === null && visible, piecesRef, requestRef });
}

type OutputPiecesOptions = {
    deviceId: string;
    engine: number;
    /** True while the picture shows real output and can be seen. */
    taking: boolean;
    piecesRef: RefObject<Pieces>;
    /** Asks for a drawing, while there is a painter. */
    requestRef: RefObject<(() => void) | null>;
};

/** Keeps the latest pieces of the instrument's output, and drops them when its source or engine changes. */
function useOutputPieces({ deviceId, engine, taking, piecesRef, requestRef }: OutputPiecesOptions): void {
    useEffect(() => {
        if (!taking) {
            return undefined;
        }

        // The piece already there is not taken: nothing says how old it is.
        let latest = fermenterTelemetry.value?.[deviceId]?.scopeBuffer;
        let staleTimer: number | undefined;

        function show(list: readonly Float32Array[]): void {
            piecesRef.current = { list, revision: piecesRef.current.revision + 1 };
            requestRef.current?.();
        }

        const unsubscribe = fermenterTelemetry.subscribe((instances) => {
            const piece = instances?.[deviceId]?.scopeBuffer;
            if (piece === latest) {
                return;
            }
            latest = piece;
            window.clearTimeout(staleTimer);
            if (!piece) {
                show([]);
                return;
            }
            show([...piecesRef.current.list, piece].slice(-LINE_COUNT));
            staleTimer = window.setTimeout(() => show([]), STALE_OUTPUT_MS);
        });

        return () => {
            unsubscribe();
            window.clearTimeout(staleTimer);
            show([]);
        };
    }, [deviceId, engine, taking, piecesRef, requestRef]);
}
