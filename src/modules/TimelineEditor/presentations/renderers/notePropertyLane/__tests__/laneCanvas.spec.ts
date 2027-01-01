import { describe, expect, it } from 'vitest';

import { prepareLaneCanvas } from '../laneCanvas';

const scroller = (clientWidth: number): HTMLDivElement => {
    const element = document.createElement('div');
    Object.defineProperty(element, 'clientWidth', { value: clientWidth });
    return element;
};

describe('prepareLaneCanvas width', () => {
    it.each([
        { lead: 5, width: 800 },
        { lead: undefined, width: 805 },
    ])('paints $width px of an 805px scroller with a lead of $lead', ({ lead, width }) => {
        const canvas = document.createElement('canvas');

        const surface = prepareLaneCanvas({
            canvas,
            container: document.createElement('div'),
            scrollElement: scroller(805),
            lead,
        });

        expect(surface?.viewportWidth).toBe(width);
        expect(canvas.style.width).toBe(`${width}px`);
    });
});
