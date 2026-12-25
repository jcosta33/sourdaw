/**
 * Keeps an effect picture's canvas current. It draws at most once a frame, only while the picture can be seen,
 * and only when its shapes, the size or the theme have changed.
 */
import { type RefObject, useEffect, useRef } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

import {
    drawEffectPicture,
    effectPlot,
    type EffectPictureColors,
    type EffectPictureShapes,
} from '../renderers/drawEffectPicture';

import { FORCED_COLORS_QUERY, watchCanvasSurroundings } from './watchCanvasSurroundings';

type EffectPictureOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** The labels across the top of the picture, which the plot starts below. */
    headerRef: RefObject<HTMLElement | null>;
    shapes: EffectPictureShapes;
    visible: boolean;
};

function readColors(): EffectPictureColors {
    if (window.matchMedia(FORCED_COLORS_QUERY).matches) {
        return { stroke: 'CanvasText', quiet: 'GrayText', reference: 'GrayText', grid: 'GrayText' };
    }
    return {
        stroke: resolveToken('--color-device-fermenter', 'CanvasText'),
        quiet: resolveToken('--color-screen-label', 'GrayText'),
        reference: resolveToken('--color-screen-reference', 'GrayText'),
        grid: resolveToken('--color-screen-grid', 'GrayText'),
    };
}

export function useEffectPicture({ canvasRef, headerRef, shapes, visible }: EffectPictureOptions): void {
    const shapesRef = useRef(shapes);
    const requestRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        const context = canvas?.getContext('2d');
        if (!visible || !canvas || !context) {
            return undefined;
        }

        let frame: number | null = null;
        let drawn: string | null = null;

        function paint(target: HTMLCanvasElement, surface: CanvasRenderingContext2D): void {
            frame = null;
            const width = target.clientWidth;
            const height = target.clientHeight;
            if (width === 0 || height === 0) {
                return;
            }

            const header = headerRef.current;
            const plot = effectPlot(height, header ? header.offsetTop + header.offsetHeight : 0);
            const pixelRatio = window.devicePixelRatio || 1;
            const colors = readColors();
            const current = shapesRef.current;
            const picture = JSON.stringify([width, height, plot.top, pixelRatio, colors, current]);
            if (picture === drawn) {
                return;
            }
            drawn = picture;

            // Setting a canvas's size clears it, so only a new size is set.
            const pixelWidth = Math.round(width * pixelRatio);
            const pixelHeight = Math.round(height * pixelRatio);
            if (target.width !== pixelWidth || target.height !== pixelHeight) {
                target.width = pixelWidth;
                target.height = pixelHeight;
            }

            drawEffectPicture(surface, { width, height, pixelRatio, plot, shapes: current, colors });
        }

        const request = (): void => {
            frame ??= requestAnimationFrame(() => paint(canvas, context));
        };
        requestRef.current = request;
        const stopWatching = watchCanvasSurroundings(canvas, request);
        request();

        return () => {
            requestRef.current = null;
            stopWatching();
            if (frame !== null) {
                cancelAnimationFrame(frame);
            }
        };
    }, [canvasRef, headerRef, visible]);

    useEffect(() => {
        shapesRef.current = shapes;
        requestRef.current?.();
    }, [shapes]);
}
