import { canvasFont } from '#/utils/UI/canvasFont';

import { type MeasureText } from './routingLayout';

const ESTIMATED_CHARACTER_WIDTH = 6;

let current: { fontRevision: number; measure: MeasureText } | undefined;

function measureWithCache(): MeasureText {
    const context = document.createElement('canvas').getContext('2d');
    const widths = new Map<string, number>();

    return (text) => {
        if (!context) {
            return text.length * ESTIMATED_CHARACTER_WIDTH;
        }
        const known = widths.get(text);
        if (known !== undefined) {
            return known;
        }
        context.font = canvasFont({ family: 'sans', sizePx: 11 });
        const { width } = context.measureText(text);
        widths.set(text, width);
        return width;
    };
}

/** Measures a column name. Widths are kept until a late web font moves `fontRevision`. */
export function createNameMeasure(fontRevision: number): MeasureText {
    if (current?.fontRevision !== fontRevision) {
        current = { fontRevision, measure: measureWithCache() };
    }
    return current.measure;
}
