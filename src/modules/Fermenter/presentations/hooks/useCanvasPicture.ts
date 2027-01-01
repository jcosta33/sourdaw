/**
 * Keeps a tab picture's canvas current. It draws at most once a frame, only while the picture can be seen, and
 * only when what it shows, its size or the theme has changed.
 */
import { type RefObject, useEffect, useRef } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

import { FORCED_COLORS_QUERY, watchCanvasSurroundings } from './watchCanvasSurroundings';

export type PictureFrame = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    accent: string;
    reference: string;
    grid: string;
    fill: boolean;
    /** How far down the labels over the picture end, where the caller names them. */
    headerFoot?: number;
};

type CanvasPictureOptions<Scene> = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** Labels across the top that can take a second line, which the drawing has to stay below. */
    headerRef?: RefObject<HTMLElement | null>;
    visible: boolean;
    /** What the picture shows. It has to survive `JSON.stringify`, which tells whether it changed. */
    scene: Scene;
    draw: (context: CanvasRenderingContext2D, scene: Scene, frame: PictureFrame) => void;
};

function readColors(): Pick<PictureFrame, 'accent' | 'reference' | 'grid' | 'fill'> {
    if (window.matchMedia(FORCED_COLORS_QUERY).matches) {
        return { accent: 'CanvasText', reference: 'GrayText', grid: 'GrayText', fill: false };
    }
    return {
        accent: resolveToken('--color-device-fermenter', 'CanvasText'),
        reference: resolveToken('--color-screen-reference', 'GrayText'),
        grid: resolveToken('--color-screen-grid', 'GrayText'),
        fill: true,
    };
}

export function useCanvasPicture<Scene>({
    canvasRef,
    headerRef,
    visible,
    scene,
    draw,
}: CanvasPictureOptions<Scene>): void {
    const sceneRef = useRef(scene);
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

            const pixelRatio = window.devicePixelRatio || 1;
            const header = headerRef?.current;
            const headerFoot = header ? header.offsetTop + header.offsetHeight : undefined;
            const surroundings = { width, height, pixelRatio, headerFoot, ...readColors() };
            const current = sceneRef.current;
            const picture = JSON.stringify([surroundings, current]);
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

            draw(surface, current, surroundings);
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
    }, [canvasRef, headerRef, visible, draw]);

    useEffect(() => {
        sceneRef.current = scene;
        requestRef.current?.();
    });
}
