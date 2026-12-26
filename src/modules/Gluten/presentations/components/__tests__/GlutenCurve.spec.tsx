import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { type GlutenCurveSettings } from '../../helpers/glutenTransferCurve';
import { GlutenCurve } from '../GlutenCurve';

const SETTINGS: GlutenCurveSettings = { ...DEFAULT_PATCH, threshold: -18, ratio: 3, knee: 2, makeup: 0 };

/** Where the threshold line stands, in the curve's own units, for a threshold of -18 dB. */
const LINE_X = 253.4;

/** The units across the curve that 6 dB of its 60 dB axis takes. */
const SIX_DB = 36.2;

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
        expect(curve.querySelector('svg')).toHaveAttribute('viewBox', '0 0 362 362');
        expect(Array.from(container.querySelectorAll('text'), (text) => text.textContent)).toEqual([
            'Out',
            'In, dB',
            '−48',
            '−36',
            '−24',
        ]);
    });

    it('scales only the geometry: the drawing fills the screen and its strokes keep their width', () => {
        const { curve, container } = renderCurve();
        const drawing = curve.querySelector('svg');

        expect(curve).not.toHaveAttribute('viewBox');
        expect(drawing).toHaveAttribute('width', '100%');
        expect(drawing).toHaveAttribute('height', '100%');
        for (const slot of ['curve-grid', 'curve-reference', 'curve-threshold', 'curve-line']) {
            expect(drawing?.querySelector(`[data-slot="${slot}"]`)).toHaveAttribute(
                'vector-effect',
                'non-scaling-stroke'
            );
        }
        for (const label of container.querySelectorAll('text')) {
            expect(drawing?.contains(label)).toBe(false);
        }
    });

    // At 362px these percentages and offsets come to the places the labels had in a 362-unit drawing.
    it('places each label a fixed distance inside the edge, whatever the size of the screen', () => {
        const { container } = renderCurve();

        expect(
            Array.from(container.querySelectorAll('text'), (text) =>
                ['x', 'dx', 'y', 'dy'].map((name) => text.getAttribute(name))
            )
        ).toEqual([
            ['10', null, '18', null],
            ['100%', '-10', '100%', '-10'],
            ['20%', null, '100%', '-10'],
            ['40%', null, '100%', '-10'],
            ['60%', null, '100%', '-10'],
        ]);
    });

    it('draws the marks given to it over the screen, outside the scaled drawing', () => {
        render(
            <GlutenCurve settings={SETTINGS}>
                <circle data-slot="mark" />
            </GlutenCurve>
        );
        const curve = screen.getByRole('img', { name: 'Gluten compressor transfer curve' });

        const drawing = curve.querySelector('svg');
        const mark = curve.querySelector('[data-slot="mark"]');
        if (drawing === null || mark === null) {
            throw new Error('The curve holds neither its drawing nor the mark given to it.');
        }

        expect(mark.parentElement).toBe(curve);
        // SVG paints in document order, so a mark before the drawing would lie under the curve.
        expect(drawing.compareDocumentPosition(mark)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });

    // SVG paint is not replaced under forced colours, so each mark names the system colour it takes.
    it('takes system colours under forced colours', () => {
        const { container } = renderCurve();
        const mark = (slot: string): Element | null => container.querySelector(`[data-slot="${slot}"]`);

        const screenBox = screen.getByRole('img', { name: 'Gluten compressor transfer curve' }).parentElement;
        expect(screenBox).toHaveClass('daw-screen', ...FORCED_EDGE_CLASS_NAME.split(' '));
        for (const label of container.querySelectorAll('text')) {
            expect(label).toHaveClass('forced-colors:fill-[CanvasText]', 'forced-colors:stroke-[Canvas]');
        }
        expect(mark('curve-line')).toHaveClass('forced-colors:stroke-[CanvasText]');
        expect(mark('curve-fill')).toHaveClass('forced-colors:fill-none');
        expect(mark('curve-grid')).toHaveClass(
            'forced-colors:stroke-[CanvasText]',
            'forced-colors:[stroke-opacity:0.2]'
        );
        for (const guide of [mark('curve-reference'), mark('curve-threshold')]) {
            expect(guide).toHaveClass('forced-colors:stroke-[CanvasText]', 'forced-colors:[stroke-opacity:0.6]');
        }
        expect(mark('curve-reference')).toHaveAttribute('stroke-dasharray', '2 5');
        expect(mark('curve-threshold')).toHaveAttribute('stroke-dasharray', '3 4');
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

    it.each([
        ['on', LINE_X],
        ['away from', 100],
    ])('shows a resize cursor for a drag that starts %s the line', (_where, clientX) => {
        const { curve } = renderCurve();
        expect(curve.style.cursor).toBe('grab');

        fireEvent.pointerDown(curve, { clientX, pointerId: 1 });
        fireEvent.pointerMove(curve, { clientX: 10, pointerId: 1 });

        expect(curve.style.cursor).toBe('ew-resize');
    });

    it('shows the grab cursor again after a release away from the line', () => {
        const { curve } = renderCurve();

        fireEvent.pointerDown(curve, { clientX: LINE_X, pointerId: 1 });
        fireEvent.pointerUp(curve, { clientX: 100, pointerId: 1 });

        expect(curve.style.cursor).toBe('grab');
    });

    it('shows a resize cursor over the threshold line', () => {
        const { curve } = renderCurve();

        fireEvent.pointerMove(curve, { clientX: LINE_X + 11 });
        expect(curve.style.cursor).toBe('ew-resize');
        fireEvent.pointerMove(curve, { clientX: LINE_X + 13 });

        expect(curve.style.cursor).toBe('grab');
    });

    // A sideways finger drag is the curve's; a vertical one still scrolls the workspace.
    it('leaves a touch only vertical panning, and only where the threshold can be moved', () => {
        const { curve, unmount } = renderCurve();
        expect(curve).toHaveClass('touch-pan-y');
        unmount();

        render(<GlutenCurve settings={SETTINGS} />);

        expect(screen.getByRole('img')).not.toHaveClass('touch-pan-y');
    });

    it('shows no cursor when the threshold cannot be moved', () => {
        render(<GlutenCurve settings={SETTINGS} />);
        const curve = screen.getByRole('img');

        fireEvent.pointerDown(curve, { pointerId: 1 });
        fireEvent.pointerMove(curve, { pointerId: 1, clientX: 30 });
        fireEvent.pointerUp(curve, { pointerId: 1 });

        expect(curve.style.cursor).toBe('');
    });
});

describe('GlutenCurve threshold drag', () => {
    it.each([1, 0.625])('brings the line under a press away from it at scale %s', (scale) => {
        const { curve, change } = renderCurve({}, scale);

        // 316.75 of 362 units across is seven eighths of the 60 dB axis.
        fireEvent.pointerDown(curve, { clientX: 316.75 * scale, pointerId: 1 });

        expect(change).toHaveBeenCalledTimes(1);
        expect(change.mock.calls[0]?.[0]).toBeCloseTo(-7.5, 6);
        expect(change.mock.calls[0]?.[1]).toBe(true);

        fireEvent.pointerMove(curve, { clientX: 271.5 * scale, pointerId: 1 });

        expect(change.mock.calls[1]?.[0]).toBeCloseTo(-15, 6);
    });

    it.each([448, 280])('reads the drag against a screen measured %spx wide', (width) => {
        const { curve, change } = renderCurve({ threshold: -30 }, width / 362);

        // The line at -30 dB stands halfway across. A press 11px from it holds it, and a tenth of the width is 6 dB.
        fireEvent.pointerDown(curve, { clientX: width / 2 + 11, pointerId: 1 });
        expect(change).not.toHaveBeenCalled();
        fireEvent.pointerMove(curve, { clientX: width / 2 + 11 + width / 10, pointerId: 1 });
        fireEvent.pointerUp(curve, { pointerId: 1 });

        // A press at seven eighths of the width is away from the line, and brings the line there.
        fireEvent.pointerDown(curve, { clientX: (width * 7) / 8, pointerId: 1 });

        expect(change.mock.calls.map(([, isTransient]) => isTransient)).toEqual([true, false, true]);
        expect(change.mock.calls[0]?.[0]).toBeCloseTo(-24, 6);
        expect(change.mock.calls[1]?.[0]).toBeCloseTo(-24, 6);
        expect(change.mock.calls[2]?.[0]).toBeCloseTo(-7.5, 6);
    });

    it('marks the press and every intermediate value transient and commits the settled one exactly once', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { clientX: 100, pointerId: 1 });
        // Three interior points, then release. Asserting only the endpoints
        // could not tell a coalesced drag from a reshaped one.
        for (const clientX of [160, 200, 325.8]) {
            fireEvent.pointerMove(curve, { clientX, pointerId: 1 });
        }
        fireEvent.pointerUp(curve, { pointerId: 1 });

        expect(change.mock.calls.map(([, isTransient]) => isTransient)).toEqual([true, true, true, true, false]);
        // The commit carries the value the pointer settled on, not a re-read of
        // the `threshold` setting, which the owning view has not re-rendered yet.
        const values = change.mock.calls.map(([value]) => value);
        expect(values[4]).toBe(values[3]);
        expect(values[4]).toBeCloseTo(-6, 6);
    });

    it('commits the level of a press away from the line that did not move, exactly once', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { clientX: 181, pointerId: 1 });
        fireEvent.pointerUp(curve, { clientX: 181, pointerId: 1 });
        fireEvent.lostPointerCapture(curve, { pointerId: 1 });

        expect(change.mock.calls).toEqual([
            [-30, true],
            [-30, false],
        ]);
    });

    // A threshold of -30 dB stands at 181 units, so the edges of its grab area are whole numbers.
    it.each([181, 169, 193])('neither jumps nor writes for a press at %s, on the line', (clientX) => {
        const { curve, change } = renderCurve({ threshold: -30 });

        fireEvent.pointerDown(curve, { clientX, clientY: 50, pointerId: 1 });
        fireEvent.pointerMove(curve, { clientX, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(curve, { clientX, clientY: 50, pointerId: 1 });

        expect(change).not.toHaveBeenCalled();
    });

    it.each([169, 193])('keeps the distance to a line held at %s, the edge of its grab area', (clientX) => {
        const { curve, change } = renderCurve({ threshold: -30 });

        fireEvent.pointerDown(curve, { clientX, pointerId: 1 });
        fireEvent.pointerMove(curve, { clientX: clientX + SIX_DB, pointerId: 1 });

        expect(change).toHaveBeenCalledTimes(1);
        expect(change.mock.calls[0]?.[0]).toBeCloseTo(-24, 6);
    });

    it.each([168, 194])('jumps to a press at %s, just outside the grab area', (clientX) => {
        const { curve, change } = renderCurve({ threshold: -30 });

        fireEvent.pointerDown(curve, { clientX, pointerId: 1 });

        expect(change).toHaveBeenCalledTimes(1);
        expect(change.mock.calls[0]?.[0]).toBeCloseTo((clientX / 362) * 60 - 60, 6);
    });

    it.each([
        ['right', SIX_DB, -12],
        ['left', -SIX_DB, -24],
    ])('moves the held line when dragged %s', (_direction, across, expected) => {
        const { curve, change } = renderCurve();
        const start = { pointerId: 2, clientX: LINE_X - 11, clientY: 300 };

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientX: start.clientX + across });

        expect(change.mock.calls[0]?.[0]).toBeCloseTo(expected, 6);
    });

    it('leaves a held line where it is when the pointer moves up or down', () => {
        const { curve, change } = renderCurve();
        const start = { pointerId: 2, clientX: LINE_X, clientY: 181 };

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientY: 0 });
        fireEvent.pointerMove(curve, { ...start, clientY: 362 });
        fireEvent.pointerUp(curve, start);

        expect(change).not.toHaveBeenCalled();
    });

    it('takes no level from the height of a press or of the drag after it', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { pointerId: 2, clientX: 181, clientY: 20 });
        fireEvent.pointerMove(curve, { pointerId: 2, clientX: 181, clientY: 340 });

        expect(change.mock.calls).toEqual([[-30, true]]);
    });

    it.each([
        ['held', LINE_X, 900, 0],
        ['held', LINE_X, -500, -60],
        ['jumped', 100, 900, 0],
        ['jumped', 100, -500, -60],
    ])('stops a %s line pressed at %s and dragged to %s at %s dB', (_kind, from, to, limit) => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { clientX: from, pointerId: 1 });
        fireEvent.pointerMove(curve, { clientX: to, pointerId: 1 });
        fireEvent.pointerUp(curve, { clientX: to, pointerId: 1 });

        expect(change).toHaveBeenLastCalledWith(limit, false);
    });

    it.each([
        [0, 1],
        [0, 0.625],
        [8, 1],
        [8, 0.625],
    ])('moves the held line with knee %i at the curve scale %s and restores a cancelled preview', (knee, scale) => {
        const { curve, change } = renderCurve({ threshold: -24, knee, makeup: 6 }, scale);
        const start = { pointerId: 2, clientX: 217.2 * scale, clientY: 60 * scale };
        const sixDb = SIX_DB * scale;

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientX: start.clientX + sixDb });
        expect(change.mock.calls[0]?.[0]).toBeCloseTo(-18, 6);
        fireEvent.pointerCancel(curve, start);
        expect(change).toHaveBeenLastCalledWith(-24, true);
        fireEvent.pointerUp(curve, start);
        expect(change).toHaveBeenCalledTimes(2);

        fireEvent.pointerDown(curve, start);
        fireEvent.pointerMove(curve, { ...start, clientX: start.clientX - sixDb });
        fireEvent.pointerUp(curve, start);

        const [preview, commit] = change.mock.calls.slice(2);
        expect(preview?.[0]).toBeCloseTo(-30, 6);
        expect(commit).toEqual([preview?.[0], false]);
        expect(change).toHaveBeenCalledTimes(4);
    });

    it.each([
        ['a cancelled pointer', fireEvent.pointerCancel],
        ['lost capture', fireEvent.lostPointerCapture],
    ])('restores the old value after a jump without movement ended by %s', (_end, endDrag) => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { clientX: 181, pointerId: 1 });
        endDrag(curve, { pointerId: 1 });

        expect(change.mock.calls).toEqual([
            [-30, true],
            [-18, true],
        ]);
    });

    it('leaves the threshold alone for a press with a secondary button', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { button: 2, clientX: 100, pointerId: 1 });
        fireEvent.pointerUp(curve, { button: 2, clientX: 100, pointerId: 1 });

        expect(change).not.toHaveBeenCalled();
    });

    describe('by touch', () => {
        const finger = (clientX: number, clientY = 100) => ({ pointerId: 1, pointerType: 'touch', clientX, clientY });

        it('writes nothing for a vertical swipe, away from the line or on it', () => {
            const { curve, change } = renderCurve();

            for (const clientX of [100, LINE_X]) {
                fireEvent.pointerDown(curve, finger(clientX, 100));
                // A finger drifts a little sideways on its way down.
                fireEvent.pointerMove(curve, finger(clientX + 6, 130));
                fireEvent.pointerCancel(curve, finger(clientX + 6, 130));
            }

            expect(change).not.toHaveBeenCalled();
        });

        it('writes nothing for a swipe that drifts past the slop but goes further down than across', () => {
            const { curve, change } = renderCurve();

            fireEvent.pointerDown(curve, finger(100, 100));
            fireEvent.pointerMove(curve, finger(110, 130));
            fireEvent.pointerCancel(curve, finger(110, 130));

            expect(change).not.toHaveBeenCalled();
        });

        it('takes a sideways movement of 9px for a drag and one of 7px for nothing yet', () => {
            const { curve, change } = renderCurve();

            fireEvent.pointerDown(curve, finger(100));
            fireEvent.pointerMove(curve, finger(107));
            expect(change).not.toHaveBeenCalled();
            fireEvent.pointerMove(curve, finger(109));

            expect(change).toHaveBeenCalledTimes(1);
        });

        it('does not take a swipe the browser left to it as a tap', () => {
            const { curve, change } = renderCurve();

            fireEvent.pointerDown(curve, finger(100, 100));
            fireEvent.pointerUp(curve, finger(102, 200));

            expect(change).not.toHaveBeenCalled();
        });

        it('previews with the first sideways movement, not before', () => {
            const { curve, change } = renderCurve();

            fireEvent.pointerDown(curve, finger(181));
            fireEvent.pointerMove(curve, finger(186));
            expect(change).not.toHaveBeenCalled();
            fireEvent.pointerMove(curve, finger(181 + SIX_DB));

            expect(change).toHaveBeenCalledTimes(1);
            expect(change.mock.calls[0]?.[0]).toBeCloseTo(-24, 6);
            expect(change.mock.calls[0]?.[1]).toBe(true);
        });

        it('keeps the distance to a held line', () => {
            const { curve, change } = renderCurve();

            fireEvent.pointerDown(curve, finger(LINE_X - 11));
            fireEvent.pointerMove(curve, finger(LINE_X - 11 + SIX_DB));

            expect(change.mock.calls[0]?.[0]).toBeCloseTo(-12, 6);
        });

        it('brings the line to a tap away from it, on release', () => {
            const { curve, change } = renderCurve();

            fireEvent.pointerDown(curve, finger(181));
            expect(change).not.toHaveBeenCalled();
            fireEvent.pointerUp(curve, finger(183));

            expect(change.mock.calls).toEqual([
                [-30, true],
                [-30, false],
            ]);
        });

        it('previews on the press for a pen', () => {
            const { curve, change } = renderCurve();

            fireEvent.pointerDown(curve, { pointerId: 1, pointerType: 'pen', clientX: 181 });

            expect(change.mock.calls).toEqual([[-30, true]]);
        });
    });

    it('ignores a second pointer while one holds the line', () => {
        const { curve, change } = renderCurve();

        fireEvent.pointerDown(curve, { pointerId: 1, clientX: LINE_X });
        fireEvent.pointerDown(curve, { pointerId: 2, clientX: 0 });
        fireEvent.pointerMove(curve, { pointerId: 2, clientX: 0 });
        fireEvent.pointerUp(curve, { pointerId: 2 });

        expect(change).not.toHaveBeenCalled();
    });
});
