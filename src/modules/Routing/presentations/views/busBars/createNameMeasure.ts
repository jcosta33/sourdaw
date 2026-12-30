import { canvasFont } from '#/utils/UI/canvasFont';

import { type MeasureText } from './routingLayout';

const ESTIMATED_CHARACTER_WIDTH = 6;

/** Measures a column name; `fontRevision` makes a late web font measure again. */
export function createNameMeasure(fontRevision: number): MeasureText {
    const context = document.createElement('canvas').getContext('2d');
    const widths = new Map<string, number>();

    return (text) => {
        if (!context) {
            return text.length * ESTIMATED_CHARACTER_WIDTH;
        }
        const key = `${String(fontRevision)}:${text}`;
        const known = widths.get(key);
        if (known !== undefined) {
            return known;
        }
        context.font = canvasFont({ family: 'sans', sizePx: 11 });
        const { width } = context.measureText(text);
        widths.set(key, width);
        return width;
    };
}
