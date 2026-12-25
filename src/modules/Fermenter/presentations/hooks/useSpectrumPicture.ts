/**
 * Keeps the spectrum picture's canvas current with the latest piece of the instrument's output. It draws at
 * most once a frame, and takes no output and draws nothing while the picture cannot be seen.
 */
import { type RefObject, useEffect, useState } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

import { spectrumAxis, spectrumHasSound, spectrumLevels } from '../../models/FermenterSpectrum';
import { fermenterTelemetry } from '../../stores/fermenterTelemetryStore';
import { drawSpectrum, type SpectrumPicture } from '../renderers/drawSpectrum';

import { STALE_OUTPUT_MS } from './useOscillatorPicture';
import { FORCED_COLORS_QUERY, watchCanvasSurroundings } from './watchCanvasSurroundings';

type SpectrumPictureOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    deviceId: string;
    /** The rate the output's samples were taken at. */
    sampleRate: number;
    visible: boolean;
};

function readColors(): Pick<SpectrumPicture, 'stroke' | 'grid' | 'fill'> {
    if (window.matchMedia(FORCED_COLORS_QUERY).matches) {
        return { stroke: 'CanvasText', grid: 'GrayText', fill: false };
    }
    return {
        stroke: resolveToken('--color-device-fermenter', 'CanvasText'),
        grid: resolveToken('--color-screen-grid', 'GrayText'),
        fill: true,
    };
}

/** A piece's levels, or null where there is no piece or nothing in it reaches the scale. */
function soundOf(piece: Float32Array | undefined): Float32Array | null {
    if (!piece || piece.length === 0) {
        return null;
    }
    const levels = spectrumLevels(piece);
    return spectrumHasSound(levels) ? levels : null;
}

/** Fits the canvas to its box and draws the levels on it, once the box has a size. */
function paint(
    canvas: HTMLCanvasElement,
    context: CanvasRenderingContext2D,
    sound: Pick<SpectrumPicture, 'levels' | 'sampleRate'>
): void {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) {
        return;
    }

    // Setting a canvas's size clears it, so only a new size is set.
    const pixelRatio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * pixelRatio);
    const pixelHeight = Math.round(height * pixelRatio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
    }

    const axis = spectrumAxis(sound.sampleRate);
    drawSpectrum(context, { width, height, pixelRatio, axis, ...sound, ...readColors() });
}

/** Returns whether the picture shows sound. */
export function useSpectrumPicture({ canvasRef, deviceId, sampleRate, visible }: SpectrumPictureOptions): boolean {
    const [sounding, setSounding] = useState(false);

    useEffect(() => {
        const canvas = canvasRef.current;
        const context = canvas?.getContext('2d');
        if (!visible || !canvas || !context) {
            return undefined;
        }

        let levels: Float32Array | null = null;
        let frame: number | null = null;
        let staleTimer: number | undefined;
        // The piece already there is not taken: nothing says how old it is.
        let latest = fermenterTelemetry.value?.[deviceId]?.scopeBuffer;

        const request = (): void => {
            frame ??= requestAnimationFrame(() => {
                frame = null;
                paint(canvas, context, { levels, sampleRate });
            });
        };

        function show(next: Float32Array | null): void {
            // Silence after silence changes nothing in the picture.
            if (next === null && levels === null) {
                return;
            }
            levels = next;
            setSounding(next !== null);
            request();
        }

        const unsubscribe = fermenterTelemetry.subscribe((instances) => {
            const piece = instances?.[deviceId]?.scopeBuffer;
            if (piece === latest) {
                return;
            }
            latest = piece;
            window.clearTimeout(staleTimer);
            show(soundOf(piece));
            staleTimer = window.setTimeout(() => show(null), STALE_OUTPUT_MS);
        });
        const stopWatching = watchCanvasSurroundings(canvas, request);
        request();

        return () => {
            unsubscribe();
            stopWatching();
            window.clearTimeout(staleTimer);
            if (frame !== null) {
                cancelAnimationFrame(frame);
            }
            setSounding(false);
        };
    }, [canvasRef, deviceId, sampleRate, visible]);

    return sounding;
}
