/** Paints the master display's bars onto its canvas, in device pixels. */

import { resolveToken } from '#/utils/UI/resolveToken';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import {
    getMasterBarLevel,
    getMasterBarPixelHeight,
    MASTER_BAR_WIDTH,
    MASTER_BARS_LEFT,
    type MasterBar,
} from './masterBars';
import { type MasterSpectrum } from './masterDisplaySource';

export type MasterCanvasShape = {
    bars: readonly MasterBar[];
    room: number;
    devicePixelRatio: number;
};

export type MasterCanvasLook = { isSelected: boolean; isForcedColors: boolean };

export type MasterDisplayCanvas = {
    shape: (shape: MasterCanvasShape) => void;
    /** Reads the colours anew, so it follows the theme. */
    look: (look: MasterCanvasLook) => void;
    paint: (spectrum: MasterSpectrum | null) => void;
    clear: () => void;
};

type Fill = { style: string | CanvasGradient; alpha: number };

const readColor = (token: string): string => resolveToken(token, UNSTYLED_TOKEN_COLOR);

function getFill(context: CanvasRenderingContext2D, { isSelected, isForcedColors }: MasterCanvasLook): Fill {
    if (isForcedColors) {
        return { style: 'CanvasText', alpha: 1 };
    }
    if (!isSelected) {
        const alpha = Number.parseFloat(resolveToken('--master-bar-quiet-alpha', '1'));
        return { style: readColor('--color-master-bar-quiet'), alpha };
    }
    const gradient = context.createLinearGradient(0, 0, 0, context.canvas.height);
    gradient.addColorStop(0, readColor('--color-master-bar-top'));
    gradient.addColorStop(1, readColor('--color-master-bar-low'));
    return { style: gradient, alpha: 1 };
}

export function createMasterDisplayCanvas(canvas: HTMLCanvasElement): MasterDisplayCanvas | null {
    const context = canvas.getContext('2d');
    if (!context) {
        return null;
    }

    let current: MasterCanvasShape = { bars: [], room: 0, devicePixelRatio: 1 };
    let currentLook: MasterCanvasLook = { isSelected: false, isForcedColors: false };
    let fill: Fill = getFill(context, currentLook);

    const clear = (): void => {
        context.clearRect(0, 0, canvas.width, canvas.height);
    };

    return {
        shape: (shape) => {
            current = shape;
            const last = shape.bars.at(-1);
            const width = last ? last.x + MASTER_BAR_WIDTH - MASTER_BARS_LEFT : 0;
            canvas.style.width = `${String(width)}px`;
            canvas.width = Math.round(width * shape.devicePixelRatio);
            canvas.height = Math.round(shape.room * shape.devicePixelRatio);
            // The gradient runs down the canvas, so it follows the height.
            fill = getFill(context, currentLook);
        },
        look: (look) => {
            currentLook = look;
            fill = getFill(context, look);
        },
        paint: (spectrum) => {
            const { bars, room, devicePixelRatio } = current;
            clear();
            context.fillStyle = fill.style;
            context.globalAlpha = fill.alpha;
            for (const bar of bars) {
                const level = spectrum ? getMasterBarLevel(bar, spectrum.data, spectrum.sampleRate) : 0;
                const left = Math.round((bar.x - MASTER_BARS_LEFT) * devicePixelRatio);
                const right = Math.round((bar.x - MASTER_BARS_LEFT + MASTER_BAR_WIDTH) * devicePixelRatio);
                const height = getMasterBarPixelHeight(level, room, devicePixelRatio);
                context.fillRect(left, canvas.height - height, right - left, height);
            }
        },
        clear,
    };
}
