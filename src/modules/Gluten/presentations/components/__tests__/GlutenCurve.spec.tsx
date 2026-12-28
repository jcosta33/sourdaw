import { fireEvent, render } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { GlutenCurve } from '../GlutenCurve';

vi.mock('#/utils/UI/resolveToken', () => ({
    resolveToken: (_prop: string, fallback: string) => fallback,
}));

describe('GlutenCurve', () => {
    it('should render a canvas', () => {
        const { container } = render(
            <GlutenCurve threshold={-18} ratio={3} knee={2} makeup={0} grDb={0} inputDb={-12} width={120} height={80} />
        );
        expect(container.querySelector('canvas')).toBeTruthy();
    });

    it('should not apply a grab cursor on pointer up when non-interactive', () => {
        const { container } = render(
            <GlutenCurve threshold={-18} ratio={3} knee={2} makeup={0} grDb={0} inputDb={-12} width={120} height={80} />
        );
        const canvas = container.querySelector('canvas');
        expect(canvas).toBeTruthy();
        fireEvent.pointerDown(canvas as HTMLCanvasElement, { pointerId: 1 });
        fireEvent.pointerUp(canvas as HTMLCanvasElement, { pointerId: 1 });
        expect((canvas as HTMLCanvasElement).style.cursor).toBe('');
    });

    it('should apply a grab cursor on pointer up when interactive', () => {
        const { container } = render(
            <GlutenCurve
                threshold={-18}
                ratio={3}
                knee={2}
                makeup={0}
                grDb={0}
                inputDb={-12}
                width={120}
                height={80}
                onThresholdChange={() => {}}
            />
        );
        const canvas = container.querySelector('canvas') as HTMLCanvasElement;
        fireEvent.pointerDown(canvas, { pointerId: 1 });
        fireEvent.pointerUp(canvas, { pointerId: 1 });
        expect(canvas.style.cursor).toBe('grab');
    });

    it('should allocate backing store for width and height', async () => {
        const { container } = render(
            <GlutenCurve threshold={-18} ratio={3} knee={2} makeup={0} grDb={0} inputDb={-12} width={120} height={80} />
        );
        const canvas = container.querySelector('canvas');
        await vi.waitFor(() => {
            expect(canvas?.width).toBeGreaterThan(0);
            expect(canvas?.height).toBeGreaterThan(0);
        });
    });
});

describe('GlutenCurve — canvas attributes', () => {
    it('renders with role=img and aria-label', () => {
        const { container } = render(
            <GlutenCurve threshold={-18} ratio={3} knee={2} makeup={0} grDb={0} inputDb={-12} />
        );
        const canvas = container.querySelector('canvas');
        expect(canvas?.getAttribute('role')).toBe('img');
        expect(canvas?.getAttribute('aria-label')).toBe('Gluten compressor transfer curve');
    });

    it('uses default width=340 and height=180 when not provided', () => {
        const { container } = render(
            <GlutenCurve threshold={-18} ratio={3} knee={2} makeup={0} grDb={0} inputDb={-12} />
        );
        const canvas = container.querySelector('canvas');
        expect(canvas?.width).toBe(340);
        expect(canvas?.height).toBe(180);
    });

    it('shows grab cursor when interactive (onThresholdChange provided)', () => {
        const { container } = render(
            <GlutenCurve
                threshold={-18}
                ratio={3}
                knee={2}
                makeup={0}
                grDb={0}
                inputDb={-12}
                onThresholdChange={() => {}}
            />
        );
        const canvas = container.querySelector('canvas');
        expect(canvas?.style.cursor).toBe('grab');
    });

    it('shows no cursor when non-interactive', () => {
        const { container } = render(
            <GlutenCurve threshold={-18} ratio={3} knee={2} makeup={0} grDb={0} inputDb={-12} />
        );
        const canvas = container.querySelector('canvas');
        expect(canvas?.style.cursor).toBe('');
    });
});

describe('GlutenCurve — threshold drag interaction', () => {
    it.each([1, 0.625])('maps a threshold drag at scale %s to the same logical value', (scale) => {
        const onThresholdChange = vi.fn();
        const { container } = render(
            <GlutenCurve
                threshold={-18}
                ratio={3}
                knee={2}
                makeup={0}
                grDb={0}
                inputDb={-12}
                width={340}
                height={180}
                onThresholdChange={onThresholdChange}
            />
        );
        const canvas = container.querySelector('canvas') as HTMLCanvasElement;
        canvas.getBoundingClientRect = () => ({
            left: 0,
            top: 0,
            width: 340 * scale,
            height: 180 * scale,
            right: 340 * scale,
            bottom: 180 * scale,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });

        fireEvent.pointerDown(canvas, { clientY: 50 * scale, pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientY: 30 * scale, pointerId: 1 });

        expect(onThresholdChange).toHaveBeenCalledTimes(1);
        const value = onThresholdChange.mock.calls[0]?.[0];
        // yRatio = (30 - 10) / (180 - 20) = 0.125
        // db = 0 - 0.125 * (0 - (-60)) = -7.5
        expect(value).toBeCloseTo(-7.5, 1);
        expect(value).toBeGreaterThanOrEqual(-60);
        expect(value).toBeLessThanOrEqual(0);
    });

    it('marks every intermediate value transient and commits the settled one exactly once', () => {
        const onThresholdChange = vi.fn();
        const { container } = render(
            <GlutenCurve
                threshold={-18}
                ratio={3}
                knee={2}
                makeup={0}
                grDb={0}
                inputDb={-12}
                width={340}
                height={180}
                onThresholdChange={onThresholdChange}
            />
        );
        const canvas = container.querySelector('canvas') as HTMLCanvasElement;
        canvas.getBoundingClientRect = () => ({
            left: 0,
            top: 0,
            width: 340,
            height: 180,
            right: 340,
            bottom: 180,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });

        fireEvent.pointerDown(canvas, { clientY: 50, pointerId: 1 });
        // Three interior points, then release. Asserting only the endpoints
        // could not tell a coalesced drag from a reshaped one.
        for (const clientY of [40, 30, 20]) {
            fireEvent.pointerMove(canvas, { clientY, pointerId: 1 });
        }
        fireEvent.pointerUp(canvas, { pointerId: 1 });

        const transientFlags = onThresholdChange.mock.calls.map(([, isTransient]) => isTransient);
        expect(transientFlags).toEqual([true, true, true, false]);

        // The commit carries the value the pointer settled on, not a re-read of
        // the `threshold` prop, which the owning view has not re-rendered yet.
        const values = onThresholdChange.mock.calls.map(([value]) => value);
        expect(values[3]).toBe(values[2]);
        // yRatio = (20 - 10) / 160 = 0.0625 -> db = -3.75
        expect(values[3]).toBeCloseTo(-3.75, 2);
    });

    it('commits nothing when the pointer is pressed and released without moving', () => {
        const onThresholdChange = vi.fn();
        const { container } = render(
            <GlutenCurve
                threshold={-18}
                ratio={3}
                knee={2}
                makeup={0}
                grDb={0}
                inputDb={-12}
                onThresholdChange={onThresholdChange}
            />
        );
        const canvas = container.querySelector('canvas') as HTMLCanvasElement;

        fireEvent.pointerDown(canvas, { clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(canvas, { pointerId: 1 });

        expect(onThresholdChange).not.toHaveBeenCalled();
    });

    it('changes cursor to grabbing during active drag', () => {
        const { container } = render(
            <GlutenCurve
                threshold={-18}
                ratio={3}
                knee={2}
                makeup={0}
                grDb={0}
                inputDb={-12}
                onThresholdChange={() => {}}
            />
        );
        const canvas = container.querySelector('canvas') as HTMLCanvasElement;
        fireEvent.pointerDown(canvas, { pointerId: 1 });
        expect(canvas.style.cursor).toBe('grabbing');
    });
});

it.each([
    [0, 1],
    [8, 0.625],
])('anchors the handle with knee %i at scale %f and restores cancelled previews', (knee, scale) => {
    const change = vi.fn();
    const { getByRole } = render(
        <GlutenCurve
            threshold={-24}
            ratio={4}
            knee={knee}
            makeup={6}
            grDb={0}
            inputDb={-12}
            width={340}
            height={180}
            onThresholdChange={change}
        />
    );
    const canvas = getByRole('img');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 340 * scale, 180 * scale);
    const start = { pointerId: 2, clientX: 202 * scale, clientY: (knee === 0 ? 58 : 60) * scale };
    fireEvent.pointerDown(canvas, start);
    fireEvent.pointerMove(canvas, start);
    expect(change).not.toHaveBeenCalled();
    fireEvent.pointerMove(canvas, { ...start, clientY: start.clientY - 16 * scale });
    expect(change).toHaveBeenLastCalledWith(-18, true);
    fireEvent.pointerCancel(canvas, start);
    expect(change).toHaveBeenLastCalledWith(-24, true);
    fireEvent.pointerUp(canvas, start);
    expect(change).toHaveBeenCalledTimes(2);
    fireEvent.pointerDown(canvas, start);
    fireEvent.pointerMove(canvas, { ...start, clientY: start.clientY + 16 * scale });
    fireEvent.pointerUp(canvas, start);
    expect(change.mock.calls.slice(2)).toEqual([
        [-30, true],
        [-30, false],
    ]);
});
