import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { screenDeviceRatio, sizeScreenCanvas } from '../screenCanvas';

/**
 * `sizeScreenCanvas` owns the device-pixel sizing of a screen canvas: the
 * backing store is the CSS size times a device ratio capped at 2, the CSS size
 * is pinned on the element, and the context is scaled so drawing stays in CSS
 * pixels. The 2D context is a double that records the transform it receives.
 */

const createCtx = () => {
    const setTransform = vi.fn();
    return { ctx: { setTransform } as unknown as CanvasRenderingContext2D, setTransform };
};

describe('screenDeviceRatio', () => {
    let originalDevicePixelRatio: number;

    beforeEach(() => {
        originalDevicePixelRatio = window.devicePixelRatio;
    });

    afterEach(() => {
        window.devicePixelRatio = originalDevicePixelRatio;
    });

    it('is the device ratio up to 2, and 1 when none is reported', () => {
        window.devicePixelRatio = 1.5;
        expect(screenDeviceRatio()).toBe(1.5);
        window.devicePixelRatio = 3;
        expect(screenDeviceRatio()).toBe(2);
        window.devicePixelRatio = 0;
        expect(screenDeviceRatio()).toBe(1);
    });
});

describe('sizeScreenCanvas', () => {
    let originalDevicePixelRatio: number;

    beforeEach(() => {
        originalDevicePixelRatio = window.devicePixelRatio;
    });

    afterEach(() => {
        window.devicePixelRatio = originalDevicePixelRatio;
    });

    it('sets the backing store to the CSS size at a device ratio of 1', () => {
        window.devicePixelRatio = 1;
        const canvas = document.createElement('canvas');
        const { ctx, setTransform } = createCtx();

        sizeScreenCanvas(canvas, ctx, 300, 120);

        expect(canvas.width).toBe(300);
        expect(canvas.height).toBe(120);
        expect(canvas.style.width).toBe('300px');
        expect(canvas.style.height).toBe('120px');
        expect(setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
    });

    it('doubles the backing store and scales the context at a device ratio of 2', () => {
        window.devicePixelRatio = 2;
        const canvas = document.createElement('canvas');
        const { ctx, setTransform } = createCtx();

        sizeScreenCanvas(canvas, ctx, 300, 120);

        expect(canvas.width).toBe(600);
        expect(canvas.height).toBe(240);
        expect(canvas.style.width).toBe('300px');
        expect(canvas.style.height).toBe('120px');
        expect(setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    });

    it('caps the device ratio at 2', () => {
        window.devicePixelRatio = 3;
        const canvas = document.createElement('canvas');
        const { ctx, setTransform } = createCtx();

        sizeScreenCanvas(canvas, ctx, 300, 120);

        expect(canvas.width).toBe(600);
        expect(canvas.height).toBe(240);
        expect(setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    });

    it('rounds the backing store to whole pixels at a fractional ratio', () => {
        window.devicePixelRatio = 1.5;
        const canvas = document.createElement('canvas');
        const { ctx, setTransform } = createCtx();

        sizeScreenCanvas(canvas, ctx, 301, 121);

        expect(canvas.width).toBe(452);
        expect(canvas.height).toBe(182);
        expect(canvas.style.width).toBe('301px');
        expect(canvas.style.height).toBe('121px');
        expect(setTransform).toHaveBeenCalledWith(1.5, 0, 0, 1.5, 0, 0);
    });

    it('falls back to a ratio of 1 when no device ratio is reported', () => {
        window.devicePixelRatio = 0;
        const canvas = document.createElement('canvas');
        const { ctx, setTransform } = createCtx();

        sizeScreenCanvas(canvas, ctx, 300, 120);

        expect(canvas.width).toBe(300);
        expect(setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
    });
});
