import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { XYPad } from '../XYPad';

type PadProps = Parameters<typeof XYPad>[0];

function gestureProps(overrides: Partial<PadProps> = {}) {
    return {
        name: 'Test pad',
        description: 'Two knobs set the same values.',
        onGestureStart: () => true,
        onPointerChange: () => true,
        onGestureEnd: async () => undefined,
        onGestureCancel: () => undefined,
        ...overrides,
    };
}

function axisSpies(onXChange: (x: number) => void, onYChange: (y: number) => void) {
    return gestureProps({
        onPointerChange: (x, y) => {
            onXChange(x);
            onYChange(y);
            return true;
        },
    });
}

// jsdom's getBoundingClientRect returns zeros; the pointer handler divides by
// rect.width/height, so patch it to a non-zero box to exercise the normalisation.
function patchRect(width: number, height: number) {
    return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        width,
        height,
        left: 0,
        top: 0,
        right: width,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
    });
}

function padOf(): HTMLElement {
    return screen.getByRole('group', { name: 'Test pad' });
}

function partOf(selector: string): HTMLElement {
    const part = padOf().querySelector<HTMLElement>(selector);
    if (!part) {
        throw new Error(`Expected the pad part ${selector}`);
    }
    return part;
}

describe('XYPad', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('display element', () => {
        it('fills its column 150px high with a crosshair cursor and no touch panning', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            const pad = padOf();
            expect(pad).toHaveClass('w-full', 'h-[150px]', 'overflow-clip');
            expect(pad.style.cursor).toBe('crosshair');
            expect(pad.style.touchAction).toBe('none');
        });

        it('names the pad and describes the other controls for the same values', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            expect(padOf()).toHaveAccessibleDescription('Two knobs set the same values.');
        });

        it('defaults labels to X/Y when none are provided', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            expect(screen.getByText('X')).toBeInTheDocument();
            expect(screen.getByText('Y')).toBeInTheDocument();
        });

        it('draws custom x/y labels when provided', () => {
            render(<XYPad xValue={0.5} yValue={0.5} xLabel="Cutoff" yLabel="Reso" {...gestureProps()} />);
            expect(screen.getByText('Cutoff')).toBeInTheDocument();
            expect(screen.getByText('Reso')).toBeInTheDocument();
            expect(screen.queryByText('X')).toBeNull();
            expect(screen.queryByText('Y')).toBeNull();
        });

        it('takes the shared edge for forced colours', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            expect(padOf()).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
        });

        it('draws its labels over the dot on an opaque patch of the ground', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            const dot = partOf('[data-pad-puck]');
            for (const text of ['X', 'Y']) {
                const label = screen.getByText(text);
                expect(label).toHaveClass('bg-screen');
                expect(dot.compareDocumentPosition(label)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
            }
        });

        it("ends each label's soft edge before the line round the pad", () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            // The labels stand 7px from the top and bottom, and the pad's recess draws its line 2px deep.
            const room = 7 - 2;
            for (const text of ['X', 'Y']) {
                const label = screen.getByText(text);
                const [, blur, spread] = /shadow-\[0_0_(\d+)px_(\d+)px\]/u.exec(label.className) ?? [];
                expect(label.className).toMatch(/(?:top|bottom)-\[7px\]/u);
                expect(Number(spread) + Number(blur) / 2).toBeLessThanOrEqual(room);
                expect(Number(spread) - Number(blur) / 2).toBeGreaterThan(0);
            }
        });

        it('draws a 4 by 4 grid', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            const columns = [...padOf().querySelectorAll<HTMLElement>('[data-pad-grid="column"]')];
            const rows = [...padOf().querySelectorAll<HTMLElement>('[data-pad-grid="row"]')];
            expect(columns.map((line) => line.style.left)).toEqual(['25%', '50%', '75%']);
            expect(rows.map((line) => line.style.top)).toEqual(['25%', '50%', '75%']);
            for (const line of [...columns, ...rows]) {
                expect(line).toHaveClass('bg-screen-grid');
            }
        });
    });

    describe('pointer value mapping (updateFromPointer)', () => {
        it('normalises a pointer to x in [0,1] and y inverted, on pointer down', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            render(<XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} />);
            const pad = padOf();
            // click at (30, 25) in a 100×100 box → x=0.30, y=1-0.25=0.75
            fireEvent.pointerDown(pad, { clientX: 30, clientY: 25, pointerId: 1 });
            expect(onXChange).toHaveBeenLastCalledWith(0.3);
            expect(onYChange).toHaveBeenLastCalledWith(0.75);
        });

        it('clamps an out-of-range pointer to the [0,1] bounds', async () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            render(<XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} />);
            const pad = padOf();
            // top-left corner (negative-ish) → clamped to (0, 1); bottom-right → (1, 0)
            fireEvent.pointerDown(pad, { clientX: -50, clientY: -50, pointerId: 1 });
            expect(onXChange).toHaveBeenLastCalledWith(0);
            expect(onYChange).toHaveBeenLastCalledWith(1);

            await act(async () => {
                fireEvent.pointerUp(pad, { clientX: -50, clientY: -50, pointerId: 1 });
            });
            fireEvent.pointerDown(pad, { clientX: 200, clientY: 200, pointerId: 2 });
            expect(onXChange).toHaveBeenLastCalledWith(1);
            expect(onYChange).toHaveBeenLastCalledWith(0);
        });

        it('does not emit on pointer move before a pointer down (drag not started)', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            render(<XYPad xValue={0.5} yValue={0.5} {...axisSpies(onXChange, onYChange)} />);
            const pad = padOf();
            fireEvent.pointerMove(pad, { clientX: 40, clientY: 40, pointerId: 1 });
            expect(onXChange).not.toHaveBeenCalled();
            expect(onYChange).not.toHaveBeenCalled();
        });

        it('emits on pointer move only after a pointer down starts the drag', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            render(<XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} />);
            const pad = padOf();
            fireEvent.pointerDown(pad, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerMove(pad, { clientX: 60, clientY: 80, pointerId: 1 });
            expect(onXChange).toHaveBeenLastCalledWith(0.6);
            // 1 - 80/100 = 0.1999... due to float; assert closeness
            const lastY = onYChange.mock.calls.at(-1)![0];
            expect(lastY).toBeCloseTo(0.2, 10);
        });

        it('stops emitting after pointer up ends the drag', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            render(<XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} />);
            const pad = padOf();
            fireEvent.pointerDown(pad, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerUp(pad, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerMove(pad, { clientX: 90, clientY: 90, pointerId: 1 });
            // last call is still from the pointerDown, not the post-up move
            expect(onXChange).toHaveBeenCalledTimes(1);
        });

        it('stops emitting after pointer cancel ends the drag', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            render(<XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} />);
            const pad = padOf();
            fireEvent.pointerDown(pad, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerCancel(pad, { pointerId: 1 });
            fireEvent.pointerMove(pad, { clientX: 90, clientY: 90, pointerId: 1 });
            // only the pointerDown emitted; the post-cancel move is suppressed
            expect(onXChange).toHaveBeenCalledTimes(1);
        });
    });

    describe('gesture', () => {
        it('previews one pair per tracked sample and settles once', () => {
            patchRect(100, 100);
            const onPointerChange = vi.fn().mockReturnValue(true);
            const onGestureEnd = vi.fn().mockResolvedValue(undefined);
            const onGestureCancel = vi.fn();
            const { unmount } = render(
                <XYPad
                    xValue={0.5}
                    yValue={0.5}
                    {...gestureProps({ onPointerChange, onGestureEnd, onGestureCancel })}
                />
            );
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent.pointerMove(pad, { clientX: 90, clientY: 10, pointerId: 2 });
            fireEvent.pointerUp(pad, { pointerId: 2 });
            expect(onGestureEnd).not.toHaveBeenCalled();
            fireEvent.pointerMove(pad, { clientX: 70, clientY: 20, pointerId: 1 });
            expect(onPointerChange.mock.calls).toEqual([
                [0.2, 0.7],
                [0.7, 0.8],
            ]);

            fireEvent.pointerUp(pad, { clientX: 70, clientY: 20, pointerId: 1 });
            fireEvent.lostPointerCapture(pad, { pointerId: 1 });
            expect(onGestureEnd).toHaveBeenCalledOnce();
            unmount();
            expect(onGestureCancel).not.toHaveBeenCalled();
        });

        it('captures changed release coordinates without a move', async () => {
            patchRect(100, 100);
            const onPointerChange = vi.fn().mockReturnValue(true);
            const onGestureEnd = vi.fn().mockResolvedValue(undefined);
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onPointerChange, onGestureEnd })} />);
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            await act(async () => {
                fireEvent.pointerUp(pad, { clientX: 80, clientY: 10, pointerId: 1 });
            });
            expect(onPointerChange.mock.calls).toEqual([
                [0.2, 0.7],
                [0.8, 0.9],
            ]);
            expect(onGestureEnd).toHaveBeenCalledOnce();
        });

        it('captures no pointer and previews nothing when the drag is refused', () => {
            patchRect(100, 100);
            const onPointerChange = vi.fn().mockReturnValue(true);
            render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart: () => false, onPointerChange })} />
            );
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent.pointerMove(pad, { clientX: 40, clientY: 40, pointerId: 1 });
            expect(onPointerChange).not.toHaveBeenCalled();
        });

        it('starts no drag from a secondary button', () => {
            patchRect(100, 100);
            const onGestureStart = vi.fn().mockReturnValue(true);
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart })} />);

            fireEvent.pointerDown(padOf(), {
                button: 2,
                clientX: 20,
                clientY: 30,
                pointerId: 1,
            });
            expect(onGestureStart).not.toHaveBeenCalled();
        });

        it.each(['pointerCancel', 'lostPointerCapture'] as const)('cancels the drag once on %s', (event) => {
            patchRect(100, 100);
            const onGestureCancel = vi.fn();
            const onGestureEnd = vi.fn().mockResolvedValue(undefined);
            const { unmount } = render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureCancel, onGestureEnd })} />
            );
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent[event](pad, { pointerId: 1 });
            fireEvent.pointerUp(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            unmount();
            expect(onGestureCancel).toHaveBeenCalledOnce();
            expect(onGestureEnd).not.toHaveBeenCalled();
        });

        it('cancels a drag that is still held when the pad unmounts', () => {
            patchRect(100, 100);
            const onGestureCancel = vi.fn();
            const { unmount } = render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureCancel })} />);

            fireEvent.pointerDown(padOf(), { clientX: 20, clientY: 30, pointerId: 1 });
            unmount();
            expect(onGestureCancel).toHaveBeenCalledOnce();
        });

        it('ignores invalid geometry and resumes with a valid pointer sample', () => {
            const rect = patchRect(0, 100);
            const onPointerChange = vi.fn().mockReturnValue(true);
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onPointerChange })} />);
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            rect.mockReturnValue(new DOMRect(0, 0, Number.NaN, 100));
            fireEvent.pointerMove(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            expect(onPointerChange).not.toHaveBeenCalled();

            rect.mockReturnValue(new DOMRect(0, 0, 100, 100));
            fireEvent.pointerMove(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            expect(onPointerChange).toHaveBeenCalledExactlyOnceWith(0.2, 0.7);
        });

        it('accepts the next drag after a rejected release', async () => {
            patchRect(100, 100);
            const onGestureStart = vi.fn().mockReturnValue(true);
            const onGestureEnd = vi
                .fn()
                .mockRejectedValueOnce(new Error('Release failed'))
                .mockResolvedValue(undefined);
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart, onGestureEnd })} />);
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            await act(async () => {
                fireEvent.pointerUp(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            });
            fireEvent.pointerDown(pad, { clientX: 70, clientY: 10, pointerId: 2 });
            expect(onGestureStart).toHaveBeenCalledTimes(2);
        });

        it('blocks a second drag until the release has settled', async () => {
            patchRect(100, 100);
            const release = Promise.withResolvers<void>();
            const onGestureStart = vi.fn().mockReturnValue(true);
            render(
                <XYPad
                    xValue={0.5}
                    yValue={0.5}
                    {...gestureProps({ onGestureStart, onGestureEnd: () => release.promise })}
                />
            );
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent.pointerUp(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent.pointerDown(pad, { clientX: 70, clientY: 10, pointerId: 2 });
            expect(onGestureStart).toHaveBeenCalledOnce();

            await act(async () => {
                release.resolve();
                await release.promise;
            });
            fireEvent.pointerDown(pad, { clientX: 70, clientY: 10, pointerId: 2 });
            expect(onGestureStart).toHaveBeenCalledTimes(2);
        });
    });

    describe('puck position render', () => {
        it('puts the puck and crosshair at xValue across and (1-yValue) down', () => {
            render(<XYPad xValue={0.4} yValue={0.3} {...gestureProps()} />);
            const puck = partOf('[data-pad-puck]');
            expect([puck.style.left, puck.style.top]).toEqual(['40%', '70%']);
            expect(partOf('[data-pad-crosshair="x"]').style.left).toBe('40%');
            expect(partOf('[data-pad-crosshair="y"]').style.top).toBe('70%');
        });
    });

    describe('legibility', () => {
        it('draws both labels over the puck, each on the display ground', () => {
            render(<XYPad xValue={0.4} yValue={0.3} xLabel="Cutoff" yLabel="Reso" {...gestureProps()} />);
            expect(padOf()).toHaveClass('daw-screen');
            const puck = partOf('[data-pad-puck]');
            for (const text of ['Cutoff', 'Reso']) {
                const label = screen.getByText(text);
                expect(puck.compareDocumentPosition(label)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
                expect(label).toHaveClass('bg-screen', 'text-screen-label');
            }
        });

        it('paints with theme tokens and no fixed colour', () => {
            render(<XYPad xValue={0.4} yValue={0.3} {...gestureProps()} />);
            expect(padOf().outerHTML).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(/i);
        });

        it('keeps both percentages available to screen readers', () => {
            render(<XYPad xValue={0.4} yValue={0.3} xLabel="Cutoff" yLabel="Reso" {...gestureProps()} />);
            const readout = partOf('[aria-live="polite"]');
            expect(readout).toHaveTextContent('Cutoff 40%, Reso 30%');
            expect(readout).toHaveClass('sr-only');
        });
    });
});
