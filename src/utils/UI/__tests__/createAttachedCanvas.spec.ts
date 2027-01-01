import { afterEach, describe, expect, it } from 'vitest';

import { createAttachedCanvas } from '../createAttachedCanvas';

describe('createAttachedCanvas', () => {
    afterEach(() => {
        document.body.replaceChildren();
    });

    it('returns a canvas attached to the body, hidden from view and from assistive technology', () => {
        const canvas = createAttachedCanvas();

        expect(canvas).toBeInstanceOf(HTMLCanvasElement);
        expect(canvas.parentElement).toBe(document.body);
        expect(canvas.style.display).toBe('none');
        expect(canvas.getAttribute('aria-hidden')).toBe('true');
    });
});
