import { useRef, useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { isDragGestureActive } from '#/utils/UI/activeDragGesture';

import { XYPad } from '../XYPad';

type PadProps = Parameters<typeof XYPad>[0];

function gestureProps(overrides: Partial<PadProps> = {}) {
    return {
        name: 'Test pad',
        description: 'Two knobs set the same values.',
        onGestureStart: () => true,
        onPointerChange: () => true,
        onGestureEnd: () => undefined,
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

/** The text that holds the values for a screen reader that reads through the pad. */
const READABLE_VALUES = 'span.sr-only:not([aria-live])';

function partOf(selector: string): HTMLElement {
    const part = padOf().querySelector<HTMLElement>(selector);
    if (!part) {
        throw new Error(`Expected the pad part ${selector}`);
    }
    return part;
}

const PAGE_LEAVES = [
    { leaving: 'the window loses focus', leave: () => fireEvent.blur(window) },
    {
        leaving: 'the page is hidden',
        leave: () => {
            vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
            fireEvent(document, new Event('visibilitychange'));
        },
    },
];

describe('XYPad', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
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
            expect(screen.getByText('Cutoff')).toHaveClass('text-[11px]');
            expect(screen.getByText('Reso')).toHaveClass('text-[11px]');
            expect(screen.queryByText('X')).toBeNull();
            expect(screen.queryByText('Y')).toBeNull();
        });

        it('takes the shared edge for forced colours', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            expect(padOf()).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
        });

        it('keeps what it draws 1px free of the display’s edge', () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            expect(partOf('[data-pad-puck]').parentElement).toHaveClass('[clip-path:inset(1px)]');
        });

        it("draws each label over the dot's halo and under the dot itself", () => {
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);
            const halo = partOf('[data-pad-halo]');
            const dot = partOf('[data-pad-puck]');
            for (const text of ['X', 'Y']) {
                const label = screen.getByText(text);
                expect(label).toHaveClass('bg-screen');
                expect(halo.compareDocumentPosition(label)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
                expect(label.compareDocumentPosition(dot)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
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

    describe('leaving the page during a drag', () => {
        it.each(PAGE_LEAVES)('releases the drag, once, when $leaving', ({ leave }) => {
            patchRect(100, 100);
            const onPointerChange = vi.fn(() => true);
            const onGestureEnd = vi.fn();
            const onGestureCancel = vi.fn();
            render(
                <XYPad xValue={0} yValue={0} {...gestureProps({ onPointerChange, onGestureEnd, onGestureCancel })} />
            );
            const pad = padOf();
            fireEvent.pointerDown(pad, { clientX: 30, clientY: 25, pointerId: 1 });

            leave();

            expect(onGestureEnd).toHaveBeenCalledTimes(1);
            expect(isDragGestureActive()).toBe(false);

            fireEvent.pointerMove(pad, { clientX: 60, clientY: 60, pointerId: 1 });
            fireEvent.pointerUp(pad, { clientX: 60, clientY: 60, pointerId: 1 });
            fireEvent.lostPointerCapture(pad, { pointerId: 1 });
            leave();

            expect(onPointerChange).toHaveBeenCalledTimes(1);
            expect(onGestureEnd).toHaveBeenCalledTimes(1);
            expect(onGestureCancel).not.toHaveBeenCalled();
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

    describe('grabbing the dot', () => {
        // The pad is 200 by 100, so a dot at (0.3, 0.7) is centred on (60, 30).
        function renderDot(xValue = 0.3, yValue = 0.7) {
            patchRect(200, 100);
            const onPointerChange = vi.fn().mockReturnValue(true);
            render(<XYPad xValue={xValue} yValue={yValue} {...gestureProps({ onPointerChange })} />);
            return { pad: padOf(), onPointerChange };
        }

        function lastPair(onPointerChange: ReturnType<typeof vi.fn>): [number, number] {
            return onPointerChange.mock.calls.at(-1) as [number, number];
        }

        it.each([1, 5, 6.9])('gives the starting pair itself for a press and release %spx off centre', (distance) => {
            const { pad, onPointerChange } = renderDot();

            fireEvent.pointerDown(pad, { clientX: 60 + distance, clientY: 30, pointerId: 1 });
            fireEvent.pointerUp(pad, { clientX: 60 + distance, clientY: 30, pointerId: 1 });

            expect(onPointerChange.mock.calls).toEqual([[0.3, 0.7]]);
        });

        it.each([1, 10])('moves the dot as far as a %spx move after an off-centre grab', (move) => {
            const { pad, onPointerChange } = renderDot();

            fireEvent.pointerDown(pad, { clientX: 65, clientY: 30, pointerId: 1 });
            fireEvent.pointerMove(pad, { clientX: 65 + move, clientY: 30, pointerId: 1 });

            expect(lastPair(onPointerChange)[0]).toBeCloseTo(0.3 + move / 200, 10);
            expect(lastPair(onPointerChange)[1]).toBe(0.7);
        });

        it('jumps to a press 8px off the centre', () => {
            const { pad, onPointerChange } = renderDot();

            fireEvent.pointerDown(pad, { clientX: 68, clientY: 30, pointerId: 1 });

            expect(lastPair(onPointerChange)[0]).toBeCloseTo(0.34, 10);
        });

        it.each([
            [38, 0.62],
            [22, 0.78],
        ])('jumps to a press 8px straight off the centre, at %spx down', (clientY, y) => {
            const { pad, onPointerChange } = renderDot();

            fireEvent.pointerDown(pad, { clientX: 60, clientY, pointerId: 1 });

            expect(lastPair(onPointerChange)[1]).toBeCloseTo(y, 10);
        });

        it('reaches exactly 0 and 1 beyond every edge after an off-centre grab', () => {
            const { pad, onPointerChange } = renderDot();
            fireEvent.pointerDown(pad, { clientX: 64, clientY: 33, pointerId: 1 });

            fireEvent.pointerMove(pad, { clientX: -40, clientY: -40, pointerId: 1 });
            expect(lastPair(onPointerChange)).toEqual([0, 1]);
            fireEvent.pointerMove(pad, { clientX: 260, clientY: 160, pointerId: 1 });
            expect(lastPair(onPointerChange)).toEqual([1, 0]);
        });

        it('grabs the visible half of a dot on the edge', () => {
            const { pad, onPointerChange } = renderDot(1, 0.7);

            fireEvent.pointerDown(pad, { clientX: 195, clientY: 30, pointerId: 1 });
            expect(onPointerChange.mock.calls).toEqual([[1, 0.7]]);
            fireEvent.pointerMove(pad, { clientX: 185, clientY: 30, pointerId: 1 });

            expect(lastPair(onPointerChange)[0]).toBeCloseTo(0.95, 10);
        });

        it('keeps no distance into the next gesture', async () => {
            const { pad, onPointerChange } = renderDot();
            fireEvent.pointerDown(pad, { clientX: 65, clientY: 30, pointerId: 1 });
            await act(async () => {
                fireEvent.pointerUp(pad, { clientX: 65, clientY: 30, pointerId: 1 });
            });

            fireEvent.pointerDown(pad, { clientX: 150, clientY: 80, pointerId: 2 });

            expect(lastPair(onPointerChange)[0]).toBe(0.75);
            expect(lastPair(onPointerChange)[1]).toBeCloseTo(0.2, 10);
        });
    });

    describe('focus elsewhere', () => {
        it('stays where it is for a press that starts a drag, and only then', () => {
            patchRect(100, 100);
            const accept = vi.fn(() => true);
            const { rerender } = render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart: accept })} />
            );
            const press = (button: number) =>
                fireEvent.pointerDown(padOf(), { clientX: 20, clientY: 20, pointerId: 1, button });
            expect(press(2)).toBe(true);
            expect(press(0)).toBe(false);
            fireEvent.pointerCancel(padOf(), { pointerId: 1 });

            rerender(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart: () => false })} />);

            expect(press(0)).toBe(true);
        });
    });

    describe('Escape during a drag', () => {
        function startDrag(overrides: Partial<PadProps> = {}) {
            patchRect(100, 100);
            const props = gestureProps(overrides);
            const view = render(<XYPad xValue={0.5} yValue={0.5} {...props} />);
            fireEvent.pointerDown(padOf(), { clientX: 20, clientY: 30, pointerId: 1 });
            return view;
        }

        /** Presses Escape on the pad; `false` means something claimed the press. */
        function pressEscape(init: KeyboardEventInit = {}): boolean {
            return fireEvent.keyDown(padOf(), { key: 'Escape', ...init });
        }

        it('cancels the drag, frees the pointer and keeps the press from anything else', () => {
            const onPointerChange = vi.fn().mockReturnValue(true);
            const onGestureEnd = vi.fn().mockResolvedValue(undefined);
            const onGestureCancel = vi.fn();
            const release = vi.spyOn(HTMLElement.prototype, 'releasePointerCapture');
            const { unmount } = startDrag({ onPointerChange, onGestureEnd, onGestureCancel });
            const later = vi.fn();
            window.addEventListener('keydown', later, true);

            const unclaimed = pressEscape();
            window.removeEventListener('keydown', later, true);

            expect(unclaimed).toBe(false);
            expect(later).not.toHaveBeenCalled();
            expect(onGestureCancel).toHaveBeenCalledOnce();
            expect(release).toHaveBeenCalledWith(1);
            fireEvent.pointerMove(padOf(), { clientX: 80, clientY: 10, pointerId: 1 });
            fireEvent.pointerUp(padOf(), { clientX: 80, clientY: 10, pointerId: 1 });
            expect(onPointerChange).toHaveBeenCalledOnce();
            expect(onGestureEnd).not.toHaveBeenCalled();
            unmount();
            expect(onGestureCancel).toHaveBeenCalledOnce();
        });

        it('leaves an Escape alone while nothing is dragged, and a modified or repeated one during a drag', () => {
            const onGestureCancel = vi.fn();
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureCancel })} />);
            expect(pressEscape()).toBe(true);
            patchRect(100, 100);
            fireEvent.pointerDown(padOf(), { clientX: 20, clientY: 30, pointerId: 1 });

            expect(pressEscape({ shiftKey: true })).toBe(true);
            expect(pressEscape({ repeat: true })).toBe(true);
            expect(onGestureCancel).not.toHaveBeenCalled();
        });

        it.each(['release', 'pointer cancel', 'lost capture', 'a refused sample', 'unmount', 'Escape'])(
            'marks the drag as live until %s ends it',
            async (way) => {
                const onPointerChange = vi.fn().mockReturnValue(true);
                const onGestureCancel = vi.fn();
                const { unmount } = startDrag({ onPointerChange, onGestureCancel });
                expect(isDragGestureActive()).toBe(true);

                await act(async () => {
                    if (way === 'release') {
                        fireEvent.pointerUp(padOf(), { clientX: 20, clientY: 30, pointerId: 1 });
                    } else if (way === 'pointer cancel') {
                        fireEvent.pointerCancel(padOf(), { pointerId: 1 });
                    } else if (way === 'lost capture') {
                        fireEvent.lostPointerCapture(padOf(), { pointerId: 1 });
                    } else if (way === 'a refused sample') {
                        onPointerChange.mockReturnValue(false);
                        fireEvent.pointerMove(padOf(), { clientX: 80, clientY: 10, pointerId: 1 });
                    } else if (way === 'unmount') {
                        unmount();
                    } else {
                        pressEscape();
                    }
                });

                expect(isDragGestureActive()).toBe(false);
                const cancels = onGestureCancel.mock.calls.length;
                expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
                expect(onGestureCancel).toHaveBeenCalledTimes(cancels);
            }
        );

        it('takes the next drag', async () => {
            const onGestureEnd = vi.fn().mockResolvedValue(undefined);
            startDrag({ onGestureEnd });
            pressEscape();

            fireEvent.pointerDown(padOf(), { clientX: 40, clientY: 30, pointerId: 2 });
            await act(async () => {
                fireEvent.pointerUp(padOf(), { clientX: 40, clientY: 30, pointerId: 2 });
            });

            expect(onGestureEnd).toHaveBeenCalledOnce();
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

        it.each(['pointerCancel', 'lostPointerCapture'] as const)(
            "keeps the drag through a second pointer's %s",
            async (event) => {
                patchRect(100, 100);
                const onGestureCancel = vi.fn();
                const onGestureEnd = vi.fn().mockResolvedValue(undefined);
                render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureCancel, onGestureEnd })} />);
                const pad = padOf();
                fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });

                fireEvent[event](pad, { pointerId: 2 });
                await act(async () => {
                    fireEvent.pointerUp(pad, { clientX: 20, clientY: 30, pointerId: 1 });
                });

                expect(onGestureCancel).not.toHaveBeenCalled();
                expect(onGestureEnd).toHaveBeenCalledOnce();
            }
        );

        it("captures the drag's own pointer", () => {
            patchRect(100, 100);
            const capture = vi.spyOn(HTMLElement.prototype, 'setPointerCapture');
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} />);

            fireEvent.pointerDown(padOf(), { clientX: 20, clientY: 30, pointerId: 7 });

            expect(capture).toHaveBeenCalledExactlyOnceWith(7);
            expect(capture.mock.contexts).toEqual([padOf()]);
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

        it('takes a new press straight after a release', () => {
            patchRect(100, 100);
            const onGestureStart = vi.fn().mockReturnValue(true);
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart })} />);
            const pad = padOf();

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent.pointerUp(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent.pointerDown(pad, { clientX: 70, clientY: 10, pointerId: 2 });

            expect(onGestureStart).toHaveBeenCalledTimes(2);
        });
    });

    describe('puck position render', () => {
        it('puts the puck and crosshair at xValue across and (1-yValue) down', () => {
            render(<XYPad xValue={0.4} yValue={0.3} {...gestureProps()} />);
            const puck = partOf('[data-pad-puck]');
            expect([puck.style.left, puck.style.top]).toEqual(['40%', '70%']);
            const halo = partOf('[data-pad-halo]');
            expect([halo.style.left, halo.style.top]).toEqual(['40%', '70%']);
            expect(partOf('[data-pad-crosshair="x"]').style.left).toBe('40%');
            expect(partOf('[data-pad-crosshair="y"]').style.top).toBe('70%');
        });
    });

    describe('legibility', () => {
        it('keeps the puck over both labels, each on the display ground', () => {
            render(<XYPad xValue={0.4} yValue={0.3} xLabel="Cutoff" yLabel="Reso" {...gestureProps()} />);
            expect(padOf()).toHaveClass('daw-screen');
            const puck = partOf('[data-pad-puck]');
            for (const text of ['Cutoff', 'Reso']) {
                const label = screen.getByText(text);
                expect(label.compareDocumentPosition(puck)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
                expect(label).toHaveClass('bg-screen', 'text-screen-label');
            }
        });

        it('paints with theme tokens and no fixed colour', () => {
            render(<XYPad xValue={0.4} yValue={0.3} {...gestureProps()} />);
            expect(padOf().outerHTML).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(/i);
        });

        it('keeps both percentages available to screen readers', () => {
            render(<XYPad xValue={0.4} yValue={0.3} xLabel="Cutoff" yLabel="Reso" {...gestureProps()} />);
            const readout = partOf(READABLE_VALUES);
            expect(readout).toHaveTextContent('Cutoff 40%, Reso 30%');
            expect(readout).toHaveClass('sr-only');
            expect(readout.closest('[aria-hidden="true"], [hidden]')).toBeNull();
            expect(readout.nextElementSibling).toBe(partOf('[aria-live="polite"]'));
        });

        it('keeps the description out of the reading order', () => {
            render(<XYPad xValue={0.4} yValue={0.3} {...gestureProps()} />);
            expect(screen.getByText('Two knobs set the same values.')).toHaveAttribute('hidden');
            expect(padOf()).toHaveAccessibleDescription('Two knobs set the same values.');
        });
    });

    describe('spoken readout', () => {
        /**
         * A pad whose owner follows the drag, as the panel does. `Turn knob` changes a value from outside the
         * pad, and a refusing owner takes its values back at the release.
         */
        function LivePad({
            refuses = false,
            onSample = () => undefined,
            onRelease = () => undefined,
        }: {
            refuses?: boolean;
            onSample?: (x: number, y: number) => void;
            onRelease?: () => void;
        }) {
            const [pair, setPair] = useState({ x: 0.4, y: 0.3 });
            const heldRef = useRef(pair);
            return (
                <>
                    <XYPad
                        xValue={pair.x}
                        yValue={pair.y}
                        xLabel="Cutoff"
                        yLabel="Reso"
                        {...gestureProps({
                            onGestureStart: () => {
                                heldRef.current = pair;
                                return true;
                            },
                            onPointerChange: (x, y) => {
                                onSample(x, y);
                                setPair({ x, y });
                                return true;
                            },
                            onGestureEnd: () => {
                                onRelease();
                                if (refuses) {
                                    setPair({ x: 0.4, y: 0.3 });
                                }
                            },
                            onGestureCancel: () => setPair(heldRef.current),
                        })}
                    />
                    <button type="button" onClick={() => setPair((held) => ({ ...held, x: 0.55 }))}>
                        Turn knob
                    </button>
                </>
            );
        }

        function watchReadout() {
            const readout = partOf('[aria-live="polite"]');
            // The observer's callback drains its queue between awaits, so both ways in are kept.
            const delivered: MutationRecord[] = [];
            const observer = new MutationObserver((records) => delivered.push(...records));
            observer.observe(readout, { characterData: true, childList: true, subtree: true });
            const changes = () => {
                delivered.push(...observer.takeRecords());
                return delivered;
            };
            return { readout, changes };
        }

        /** Starts a drag to (0.8, 0.9) on a pad at rest. */
        function drag(pad: Parameters<typeof LivePad>[0] = {}) {
            patchRect(100, 100);
            const { unmount } = render(<LivePad {...pad} />);
            const watched = watchReadout();
            fireEvent.pointerDown(padOf(), { clientX: 80, clientY: 40, pointerId: 1 });
            fireEvent.pointerMove(padOf(), { clientX: 80, clientY: 10, pointerId: 1 });
            return { ...watched, unmount };
        }

        function release() {
            fireEvent.pointerUp(padOf(), { clientX: 80, clientY: 10, pointerId: 1 });
        }

        /** What the browser may still send a pad whose drag has already ended. */
        function laterPointerEnds() {
            fireEvent.pointerUp(padOf(), { clientX: 20, clientY: 50, pointerId: 1 });
            fireEvent.lostPointerCapture(padOf(), { pointerId: 1 });
        }

        it.each(PAGE_LEAVES)('says a moved drag’s release once when $leaving', ({ leave }) => {
            vi.useFakeTimers();
            const onRelease = vi.fn();
            const { readout, changes } = drag({ onRelease });

            leave();

            expect(onRelease).toHaveBeenCalledTimes(1);
            expect(readout.textContent).toBe('Cutoff 80%, Reso 90%');
            expect(changes()).toHaveLength(1);

            laterPointerEnds();
            act(() => {
                vi.advanceTimersByTime(999);
            });
            expect(changes()).toHaveLength(1);
            act(() => {
                vi.advanceTimersByTime(1);
            });
            laterPointerEnds();

            expect(onRelease).toHaveBeenCalledTimes(1);
            expect(changes()).toHaveLength(2);
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 80%, Reso 90%');
        });

        it.each(PAGE_LEAVES)('stays silent after a drag that moved nothing when $leaving', ({ leave }) => {
            patchRect(100, 100);
            const onSample = vi.fn();
            const onRelease = vi.fn();
            render(<LivePad onSample={onSample} onRelease={onRelease} />);
            const { readout, changes } = watchReadout();
            fireEvent.pointerDown(padOf(), { clientX: 40, clientY: 70, pointerId: 1 });
            expect(isDragGestureActive()).toBe(true);

            leave();
            laterPointerEnds();

            // The pad reports any release; its owner has only the held pair, so it writes nothing.
            expect(onRelease).toHaveBeenCalledTimes(1);
            expect(onSample.mock.calls).toEqual([[0.4, 0.3]]);
            expect(changes()).toEqual([]);
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 40%, Reso 30%');
        });

        it('is one sentence, read whole', () => {
            const { readout } = drag();

            release();

            expect(readout.childNodes).toHaveLength(1);
            expect(readout).toHaveAttribute('aria-atomic', 'true');
            expect(partOf(READABLE_VALUES).childNodes).toHaveLength(1);
        });

        it('holds still during a drag and changes once at the release', () => {
            const { readout, changes } = drag();
            expect(changes()).toEqual([]);
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 80%, Reso 90%');

            release();

            expect(changes()).toHaveLength(1);
            expect(readout.textContent).toBe('Cutoff 80%, Reso 90%');
        });

        it('says nothing after a cancelled drag', () => {
            const { readout, changes } = drag();

            fireEvent.keyDown(padOf(), { key: 'Escape' });

            expect(changes()).toEqual([]);
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 40%, Reso 30%');
        });

        it('says nothing new after a drag cancelled over an earlier release', () => {
            const { readout } = drag();
            release();

            fireEvent.pointerDown(padOf(), { clientX: 20, clientY: 50, pointerId: 2 });
            fireEvent.keyDown(padOf(), { key: 'Escape' });

            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 80%, Reso 90%');
        });

        it('says the release once, is empty a second later, and keeps the values readable', () => {
            vi.useFakeTimers();
            const { readout, changes } = drag();
            release();

            act(() => {
                vi.advanceTimersByTime(999);
            });
            expect(readout.textContent).toBe('Cutoff 80%, Reso 90%');
            expect(changes()).toHaveLength(1);

            act(() => {
                vi.advanceTimersByTime(1);
            });
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 80%, Reso 90%');
        });

        it('drops the sentence and its timer at the next press', () => {
            vi.useFakeTimers();
            const { readout } = drag();
            release();
            expect(vi.getTimerCount()).toBe(1);

            fireEvent.pointerDown(padOf(), { clientX: 20, clientY: 50, pointerId: 2 });

            expect(readout.textContent).toBe('');
            expect(vi.getTimerCount()).toBe(0);
        });

        it('leaves no timer behind when it is unmounted', () => {
            vi.useFakeTimers();
            const { unmount } = drag();
            release();
            expect(vi.getTimerCount()).toBe(1);

            unmount();

            expect(vi.getTimerCount()).toBe(0);
        });

        it('says nothing after a release that moved nothing', () => {
            patchRect(100, 100);
            render(<LivePad />);
            const { readout, changes } = watchReadout();

            fireEvent.pointerDown(padOf(), { clientX: 40, clientY: 70, pointerId: 1 });
            fireEvent.pointerUp(padOf(), { clientX: 40, clientY: 70, pointerId: 1 });

            expect(changes()).toEqual([]);
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 40%, Reso 30%');
        });

        it('says nothing when a value changes by any other way', () => {
            patchRect(100, 100);
            render(<LivePad />);
            const { readout, changes } = watchReadout();

            fireEvent.click(screen.getByRole('button', { name: 'Turn knob' }));

            expect(partOf('[data-pad-puck]').style.left).toBe('55%');
            expect(changes()).toEqual([]);
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 55%, Reso 30%');
        });

        it('follows a value changed from outside a drag', () => {
            const { rerender } = render(<XYPad xValue={0.4} yValue={0.3} {...gestureProps()} />);

            rerender(<XYPad xValue={0.5} yValue={0.3} {...gestureProps()} />);

            expect(partOf(READABLE_VALUES).textContent).toBe('X 50%, Y 30%');
            expect(partOf('[aria-live="polite"]').textContent).toBe('');
        });

        it('drops the released sentence once a value moves on, and speaks the same release again', () => {
            const { readout } = drag();
            release();

            fireEvent.click(screen.getByRole('button', { name: 'Turn knob' }));
            expect(readout.textContent).toBe('');

            fireEvent.pointerDown(padOf(), { clientX: 80, clientY: 10, pointerId: 2 });
            fireEvent.pointerUp(padOf(), { clientX: 80, clientY: 10, pointerId: 2 });
            expect(readout.textContent).toBe('Cutoff 80%, Reso 90%');
        });

        it('does not claim values its owner refused', () => {
            const { readout } = drag({ refuses: true });

            release();

            expect(partOf('[data-pad-puck]').style.left).toBe('40%');
            expect(readout.textContent).toBe('');
            expect(partOf(READABLE_VALUES).textContent).toBe('Cutoff 40%, Reso 30%');
        });
    });
});
