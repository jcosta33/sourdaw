/**
 * Keeps the filter picture's canvas current. It draws at most once a frame, only while the picture can be seen,
 * and only when a value, the size or the theme has changed.
 */
import { type RefObject, useEffect, useRef } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

import { fermenterFilterResponse, type FermenterFilterSetting } from '../../models/FermenterFilterResponse';
import {
    drawFilterCurve,
    filterAxisFrequency,
    filterAxisShare,
    type FilterPicture,
} from '../renderers/drawFilterCurve';

import { FORCED_COLORS_QUERY, watchCanvasSurroundings } from './watchCanvasSurroundings';

/** The band left above the curve for one line of labels, and below it for the frequencies. */
const PLOT_TOP = 28;
const PLOT_FOOT = 20;
/** The clear space under the labels where they take a second line. */
const LABEL_GAP = 5;

type FilterPictureOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** The labels across the top of the picture, which the curve is drawn below. */
    headerRef: RefObject<HTMLElement | null>;
    setting: FermenterFilterSetting;
    visible: boolean;
};

function readColors(): Pick<FilterPicture, 'stroke' | 'grid' | 'fill'> {
    if (window.matchMedia(FORCED_COLORS_QUERY).matches) {
        return { stroke: 'CanvasText', grid: 'GrayText', fill: false };
    }
    return {
        stroke: resolveToken('--color-device-fermenter', 'CanvasText'),
        grid: resolveToken('--color-screen-grid', 'GrayText'),
        fill: true,
    };
}

/** The curve's levels, one for each pixel column, and the level at the cutoff. */
export function curveOf(setting: FermenterFilterSetting, width: number): Pick<FilterPicture, 'levels' | 'dot'> {
    const columns = Array.from({ length: width + 1 }, (_, column) => filterAxisFrequency(column / width));
    const curve = fermenterFilterResponse(setting, columns);
    const atCutoff = fermenterFilterResponse(setting, [setting.filterCutoff]);
    const share = Math.min(1, Math.max(0, filterAxisShare(setting.filterCutoff)));

    return {
        levels: curve.kind === 'noCurve' ? null : curve.levels,
        // Without a curve the dot stands on the 0 dB line.
        dot: { share, level: atCutoff.kind === 'noCurve' ? 0 : (atCutoff.levels[0] ?? 0) },
    };
}

export function useFilterPicture({ canvasRef, headerRef, setting, visible }: FilterPictureOptions): void {
    const { filterModel, filterMode, filterCutoff, filterResonance } = setting;
    const settingRef = useRef(setting);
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
            const headerFoot = header ? header.offsetTop + header.offsetHeight : 0;
            const plot = { top: Math.max(PLOT_TOP, headerFoot + LABEL_GAP), bottom: height - PLOT_FOOT };
            const pixelRatio = window.devicePixelRatio || 1;
            const colors = readColors();
            const current = settingRef.current;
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

            const curve = curveOf(current, width);
            drawFilterCurve(surface, { width, height, pixelRatio, plot, ...curve, ...colors });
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
        settingRef.current = { filterModel, filterMode, filterCutoff, filterResonance };
        requestRef.current?.();
    }, [filterModel, filterMode, filterCutoff, filterResonance]);
}
