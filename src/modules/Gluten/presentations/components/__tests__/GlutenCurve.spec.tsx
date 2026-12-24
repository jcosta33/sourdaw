import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { type GlutenCurveSettings } from '../../helpers/glutenTransferCurve';
import { GlutenCurve } from '../GlutenCurve';

const SETTINGS: GlutenCurveSettings = { ...DEFAULT_PATCH, threshold: -18, ratio: 3, knee: 2, makeup: 0 };

/** Where the threshold line stands, in the curve's own units, for a threshold of -18 dB. */
const LINE_X = 253.4;

// jsdom gives SVG elements no pointer capture.
beforeEach(() => {
    SVGElement.prototype.setPointerCapture = () => {};
});
afterEach(() => {
    Reflect.deleteProperty(SVGElement.prototype, 'setPointerCapture');
});

function renderCurve(overrides: Partial<GlutenCurveSettings> = {}, scale = 1) {
    const change = vi.fn();
    const view = render(<GlutenCurve settings={{ ...SETTINGS, ...overrides }} onThresholdChange={change} />);
    const curve = screen.getByRole('img', { name: 'Gluten compressor transfer curve' });
    curve.getBoundingClientRect = () => new DOMRect(0, 0, 362 * scale, 362 * scale);
    return { ...view, change, curve };
}

describe('GlutenCurve', () => {
    it('is an image with a name, drawn square in the dB of its two axes', () => {
        const { curve, container } = renderCurve();

        expect(curve.tagName).toBe('svg');
        expect(curve).toHaveAttribute('viewBox', '0 0 362 362');
        expect([...container.querySelectorAll('text')].map((text) => text.textContent)).toEqual([
            'Out',
            'In, dB',
            '−48',
            '−36',
            '−24',
        ]);
    });

    it('draws the curve of the settings and the line at its threshold', () => {
        const { container } = renderCurve({ topology: 'vca', threshold: -30, ratio: 2, knee: 0, range: 60 });

        const line = container.querySelector('[data-slot="curve-line"]')?.getAttribute('d');
        // Under the threshold the output is the input; 30 dB over it, at 2:1, the output is -15 dB.
        expect(line).toMatch(/^M0\.0 362\.0L/);
        expect(line).toMatch(/L181\.0 181\.0L/);
        expect(line).toMatch(/L362\.0 90\.5$/);
        expect(container.querySelector('[data-slot="curve-threshold"]')).toHaveAttribute('d', 'M181.0 0V362');
    });

    it('shows a grab cursor after a press when the threshold can be moved', () => {
        const { curve } = renderCurve();
        expect(curve.style.cursor).toBe('grab');

        fireEvent.pointerDown(curve, { pointerId: 1 });
        expect(curve.style.cursor).toBe('grabbing');
        fireEvent.pointerUp(curve, { pointerId: 1 });

        expect(curve.style.cursor).toBe('grab');
    });

    it('shows a resize cursor over the threshold line', () => {
        const { curve } = renderCurve();

        fireEvent.pointerMove(curve, { clientX: LINE_X + 11 });
        expect(curve.style.cursor).toBe('ew-resize');
        fireEvent.pointerMove(curve, { clientX: LINE_X + 13 });

        expect(curve.style.cursor).toBe('grab');
    });

    it('shows no cursor when the threshold cannot be moved', () => {
        render(<GlutenCurve settings={SETTINGS} />);
        const curve = screen.getByRole('img');

        fireEvent.pointerDown(curve, { pointerId: 1 });
        fireEvent.pointerMove(curve, { pointerId: 1, clientY: 30 });
        fireEvent.pointerUp(curve, { pointerId: 1 });

        expect(curve.style.cursor).toBe('');
    });
});

describe('GlutenCurve threshold drag', () => {
    it.each([1, 0.625])('sets the threshold to the pressed level at scale %s', (scale) => {
        const { curve, change } = renderCurve({}, scale);

        fireEvent.pointerDown(curve, { clientY: 100 * scale, pointerId: 1 });
        fireEvent.pointerMove(curve, { clientY: 45.25 * scale, pointerId: 1 });

        // 45.25 of 362 units down from 0 dB is an eighth of the 60 dB axis.
        expect(change).toHaveBeenCalledTimes(1);
        expect(change.mock.calls[0]?.[0]).toBeCloseTo(-7.5, 6);
        expect(change.mock.calls[0]?.[1]).toBe(true);
    });

    it('marks every intermediate value transient and commits the settled one exactly once', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { clientY: 100, pointerId: 1 });
        // Three interior points, then release. Asserting only the endpoints
        // could not tell a coalesced drag from a reshaped one.
        for (const clientY of [80, 60, 36.2]) {
            fireEvent.pointerMove(curve, { clientY, pointerId: 1 });
        }
        fireEvent.pointerUp(curve, { pointerId: 1 });

        expect(change.mock.calls.map(([, isTransient]) => isTransient)).toEqual([true, true, true, false]);
        // The commit carries the value the pointer settled on, not a re-read of
        // the `threshold` setting, which the owning view has not re-rendered yet.
        const values = change.mock.calls.map(([value]) => value);
        expect(values[3]).toBe(values[2]);
        expect(values[3]).toBeCloseTo(-6, 6);
    });

    it.each([0, LINE_X])('writes nothing for a press at %s without movement', (clientX) => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { clientX, clientY: 50, pointerId: 1 });
        fireEvent.pointerMove(curve, { clientX, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(curve, { clientX, clientY: 50, pointerId: 1 });

        expect(change).not.toHaveBeenCalled();
    });

    it.each([
        ['right', 36.2, 0, -12],
        ['up', 0, -36.2, -12],
        ['left', -36.2, 0, -24],
        ['down', 0, 36.2, -24],
        ['right and up', 18.1, -18.1, -12],
    ])('moves the held line when dragged %s', (_direction, across, down, expected) => {
        const { curve, change } = renderCurve();
        // Pressed 11px off the line and far from the threshold's height, which must not matter.
        const start = { pointerId: 2, clientX: LINE_X - 11, clientY: 300 };

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientX: start.clientX + across, clientY: start.clientY + down });

        expect(change.mock.calls[0]?.[0]).toBeCloseTo(expected, 6);
    });

    it('leaves the held line where it is when dragged right and down by as much', () => {
        const { curve, change } = renderCurve();
        // Whole pixels, so half the curve each way is exactly 30 dB up one axis and down the other.
        const start = { pointerId: 2, clientX: 250, clientY: 100 };

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientX: start.clientX + 181, clientY: start.clientY + 181 });

        expect(change).not.toHaveBeenCalled();
    });

    it('takes a press more than 12px from the line as a new level', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { pointerId: 2, clientX: LINE_X - 13, clientY: 300 });
        fireEvent.pointerMove(curve, { pointerId: 2, clientX: LINE_X - 13, clientY: 181 });

        expect(change).toHaveBeenLastCalledWith(-30, true);
    });

    it.each([1, 0.625])('moves the held line at the curve scale %s and restores a cancelled preview', (scale) => {
        const { curve, change } = renderCurve({ threshold: -24, makeup: 6 }, scale);
        const start = { pointerId: 2, clientX: 217.2 * scale, clientY: 60 * scale };
        const sixDb = 36.2 * scale;

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientY: start.clientY - sixDb });
        expect(change.mock.calls[0]?.[0]).toBeCloseTo(-18, 6);
        fireEvent.pointerCancel(curve, start);
        expect(change).toHaveBeenLastCalledWith(-24, true);
        fireEvent.pointerUp(curve, start);
        expect(change).toHaveBeenCalledTimes(2);

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientY: start.clientY + sixDb });
        fireEvent.pointerUp(curve, start);

        const [preview, commit] = change.mock.calls.slice(2);
        expect(preview?.[0]).toBeCloseTo(-30, 6);
        expect(commit).toEqual([preview?.[0], false]);
        expect(change).toHaveBeenCalledTimes(4);
    });

    it('ignores a second pointer while one holds the line', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { pointerId: 1, clientX: LINE_X });
        fireEvent.pointerDown(curve, { pointerId: 2, clientX: 0 });
        fireEvent.pointerMove(curve, { pointerId: 2, clientX: 0, clientY: 90 });
        fireEvent.pointerUp(curve, { pointerId: 2 });

        expect(change).not.toHaveBeenCalled();
    });
});
