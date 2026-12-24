import { act, render, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { XYPad } from '../XYPad';

type PadProps = Parameters<typeof XYPad>[0];

function gestureProps(overrides: Partial<PadProps> = {}) {
    return {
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

describe('XYPad', () => {
    let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;

    beforeEach(() => {
        originalGetContext = HTMLCanvasElement.prototype.getContext;
    });

    afterEach(() => {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
        vi.restoreAllMocks();
    });

    describe('canvas element', () => {
        it('renders a canvas sized to the prop and with grab cursor + touchAction none', () => {
            const { container } = render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} size={80} />);
            const canvas = container.querySelector('canvas')!;
            expect(canvas.style.width).toBe('80px');
            expect(canvas.style.height).toBe('80px');
            expect(canvas.style.cursor).toBe('grab');
            expect(canvas.style.touchAction).toBe('none');
        });

        it('defaults labels to X/Y when none are provided', () => {
            // labels are drawn onto the canvas via fillText; capture them.
            const texts: string[] = [];
            const grad = { addColorStop: () => {} };
            const ctx = {
                canvas: {},
                setTransform: () => {},
                scale: () => {},
                clearRect: () => {},
                createLinearGradient: () => grad,
                createRadialGradient: () => grad,
                fillRect: () => {},
                beginPath: () => {},
                moveTo: () => {},
                lineTo: () => {},
                stroke: () => {},
                fill: () => {},
                arc: () => {},
                measureText: (text: string) => ({ width: text.length * 6 }),
                fillText: (t: string) => texts.push(t),
                save: () => {},
                translate: () => {},
                rotate: () => {},
                restore: () => {},
                fillStyle: '',
                strokeStyle: '',
                lineWidth: 1,
                font: '',
                textAlign: 'start',
            };
            // @ts-expect-error — jsdom stub covers only the '2d' path; overloaded return type intentionally incomplete (mirrors setupTests.ts)
            HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement, id: string) {
                if (id === '2d') {
                    (ctx as unknown as { canvas: HTMLCanvasElement }).canvas = this;
                    return ctx;
                }
                return null;
            };
            render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps()} size={80} />);
            // default xLabel='X', yLabel='Y' are both drawn
            expect(texts).toContain('X');
            expect(texts).toContain('Y');
        });

        it('draws custom x/y labels when provided', () => {
            const texts: string[] = [];
            const grad = { addColorStop: () => {} };
            const ctx = {
                canvas: {},
                setTransform: () => {},
                scale: () => {},
                clearRect: () => {},
                createLinearGradient: () => grad,
                createRadialGradient: () => grad,
                fillRect: () => {},
                beginPath: () => {},
                moveTo: () => {},
                lineTo: () => {},
                stroke: () => {},
                fill: () => {},
                arc: () => {},
                measureText: (text: string) => ({ width: text.length * 6 }),
                fillText: (t: string) => texts.push(t),
                save: () => {},
                translate: () => {},
                rotate: () => {},
                restore: () => {},
                fillStyle: '',
                strokeStyle: '',
                lineWidth: 1,
                font: '',
                textAlign: 'start',
            };
            // @ts-expect-error — jsdom stub covers only the '2d' path; overloaded return type intentionally incomplete (mirrors setupTests.ts)
            HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement, id: string) {
                if (id === '2d') {
                    (ctx as unknown as { canvas: HTMLCanvasElement }).canvas = this;
                    return ctx;
                }
                return null;
            };
            render(<XYPad xValue={0.5} yValue={0.5} xLabel="Cutoff" yLabel="Reso" {...gestureProps()} size={80} />);
            expect(texts).toContain('Cutoff');
            expect(texts).toContain('Reso');
            expect(texts).not.toContain('X');
            expect(texts).not.toContain('Y');
        });
    });

    describe('pointer value mapping (updateFromPointer)', () => {
        it('normalises a pointer to x in [0,1] and y inverted, on pointer down', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            const { container } = render(
                <XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} size={100} />
            );
            const canvas = container.querySelector('canvas')!;
            // click at (30, 25) in a 100×100 box → x=0.30, y=1-0.25=0.75
            fireEvent.pointerDown(canvas, { clientX: 30, clientY: 25, pointerId: 1 });
            expect(onXChange).toHaveBeenLastCalledWith(0.3);
            expect(onYChange).toHaveBeenLastCalledWith(0.75);
        });

        it('clamps an out-of-range pointer to the [0,1] bounds', async () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            const { container } = render(
                <XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} size={100} />
            );
            const canvas = container.querySelector('canvas')!;
            // top-left corner (negative-ish) → clamped to (0, 1); bottom-right → (1, 0)
            fireEvent.pointerDown(canvas, { clientX: -50, clientY: -50, pointerId: 1 });
            expect(onXChange).toHaveBeenLastCalledWith(0);
            expect(onYChange).toHaveBeenLastCalledWith(1);

            await act(async () => {
                fireEvent.pointerUp(canvas, { clientX: -50, clientY: -50, pointerId: 1 });
            });
            fireEvent.pointerDown(canvas, { clientX: 200, clientY: 200, pointerId: 2 });
            expect(onXChange).toHaveBeenLastCalledWith(1);
            expect(onYChange).toHaveBeenLastCalledWith(0);
        });

        it('does not emit on pointer move before a pointer down (drag not started)', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            const { container } = render(
                <XYPad xValue={0.5} yValue={0.5} {...axisSpies(onXChange, onYChange)} size={100} />
            );
            const canvas = container.querySelector('canvas')!;
            fireEvent.pointerMove(canvas, { clientX: 40, clientY: 40, pointerId: 1 });
            expect(onXChange).not.toHaveBeenCalled();
            expect(onYChange).not.toHaveBeenCalled();
        });

        it('emits on pointer move only after a pointer down starts the drag', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            const { container } = render(
                <XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} size={100} />
            );
            const canvas = container.querySelector('canvas')!;
            fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: 60, clientY: 80, pointerId: 1 });
            expect(onXChange).toHaveBeenLastCalledWith(0.6);
            // 1 - 80/100 = 0.1999... due to float; assert closeness
            const lastY = onYChange.mock.calls.at(-1)![0];
            expect(lastY).toBeCloseTo(0.2, 10);
        });

        it('stops emitting after pointer up ends the drag', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            const { container } = render(
                <XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} size={100} />
            );
            const canvas = container.querySelector('canvas')!;
            fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: 90, clientY: 90, pointerId: 1 });
            // last call is still from the pointerDown, not the post-up move
            expect(onXChange).toHaveBeenCalledTimes(1);
        });

        it('stops emitting after pointer cancel ends the drag', () => {
            patchRect(100, 100);
            const onXChange = vi.fn();
            const onYChange = vi.fn();
            const { container } = render(
                <XYPad xValue={0} yValue={0} {...axisSpies(onXChange, onYChange)} size={100} />
            );
            const canvas = container.querySelector('canvas')!;
            fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
            fireEvent.pointerCancel(canvas, { pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: 90, clientY: 90, pointerId: 1 });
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
            const { container, unmount } = render(
                <XYPad
                    xValue={0.5}
                    yValue={0.5}
                    {...gestureProps({ onPointerChange, onGestureEnd, onGestureCancel })}
                />
            );
            const pad = container.querySelector('canvas')!;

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
            const { container } = render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onPointerChange, onGestureEnd })} />
            );
            const pad = container.querySelector('canvas')!;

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
            const { container } = render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart: () => false, onPointerChange })} />
            );
            const pad = container.querySelector('canvas')!;

            fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
            fireEvent.pointerMove(pad, { clientX: 40, clientY: 40, pointerId: 1 });
            expect(onPointerChange).not.toHaveBeenCalled();
        });

        it('starts no drag from a secondary button', () => {
            patchRect(100, 100);
            const onGestureStart = vi.fn().mockReturnValue(true);
            const { container } = render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart })} />);

            fireEvent.pointerDown(container.querySelector('canvas')!, {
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
            const { container, unmount } = render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureCancel, onGestureEnd })} />
            );
            const pad = container.querySelector('canvas')!;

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
            const { container, unmount } = render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureCancel })} />
            );

            fireEvent.pointerDown(container.querySelector('canvas')!, { clientX: 20, clientY: 30, pointerId: 1 });
            unmount();
            expect(onGestureCancel).toHaveBeenCalledOnce();
        });

        it('ignores invalid geometry and resumes with a valid pointer sample', () => {
            const rect = patchRect(0, 100);
            const onPointerChange = vi.fn().mockReturnValue(true);
            const { container } = render(<XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onPointerChange })} />);
            const pad = container.querySelector('canvas')!;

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
            const { container } = render(
                <XYPad xValue={0.5} yValue={0.5} {...gestureProps({ onGestureStart, onGestureEnd })} />
            );
            const pad = container.querySelector('canvas')!;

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
            const { container } = render(
                <XYPad
                    xValue={0.5}
                    yValue={0.5}
                    {...gestureProps({ onGestureStart, onGestureEnd: () => release.promise })}
                />
            );
            const pad = container.querySelector('canvas')!;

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
        it('draws the puck at xValue*size and (1-yValue)*size', () => {
            const arcs: Array<[number, number, number]> = [];
            const grad = { addColorStop: () => {} };
            const ctx = {
                canvas: {},
                setTransform: () => {},
                scale: () => {},
                clearRect: () => {},
                createLinearGradient: () => grad,
                createRadialGradient: () => grad,
                fillRect: () => {},
                beginPath: () => {},
                moveTo: () => {},
                lineTo: () => {},
                stroke: () => {},
                fill: () => {},
                arc: (x: number, y: number, r: number) => arcs.push([x, y, r]),
                measureText: (text: string) => ({ width: text.length * 6 }),
                fillText: () => {},
                save: () => {},
                translate: () => {},
                rotate: () => {},
                restore: () => {},
                fillStyle: '',
                strokeStyle: '',
                lineWidth: 1,
                font: '',
                textAlign: 'start',
            };
            // @ts-expect-error — jsdom stub covers only the '2d' path; overloaded return type intentionally incomplete (mirrors setupTests.ts)
            HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement, id: string) {
                if (id === '2d') {
                    (ctx as unknown as { canvas: HTMLCanvasElement }).canvas = this;
                    return ctx;
                }
                return null;
            };
            // size=100, xValue=0.4, yValue=0.3 → puckX=40, puckY=(1-0.3)*100=70
            render(<XYPad xValue={0.4} yValue={0.3} {...gestureProps()} size={100} />);
            // the puck arc (radius 4.5) is drawn at (40, 70)
            expect(arcs).toContainEqual([40, 70, 4.5]);
        });
    });

    describe('legibility over gradient', () => {
        it('paints an opaque dark base before the gradient and draws high-contrast pilled labels after the puck', () => {
            const ops: Array<{ op: string; args: unknown[] }> = [];
            const grad = { addColorStop: () => {} };
            const ctx = {
                canvas: {},
                setTransform: () => {},
                scale: () => {},
                clearRect: () => {},
                createLinearGradient: () => grad,
                createRadialGradient: () => grad,
                fillRect: (...args: unknown[]) => ops.push({ op: 'fillRect', args: [ctx.fillStyle, ...args] }),
                beginPath: () => {},
                moveTo: () => {},
                lineTo: () => {},
                stroke: () => {},
                fill: () => {},
                arc: (...args: unknown[]) => ops.push({ op: 'arc', args }),
                measureText: (text: string) => ({ width: text.length * 6 }),
                fillText: (text: string, ...args: unknown[]) =>
                    ops.push({ op: 'fillText', args: [text, ctx.font, ctx.fillStyle, ...args] }),
                save: () => {},
                translate: () => {},
                rotate: () => {},
                restore: () => {},
                fillStyle: '',
                strokeStyle: '',
                lineWidth: 1,
                font: '',
                textAlign: 'start',
            };
            // @ts-expect-error — jsdom stub covers only the '2d' path; overloaded return type intentionally incomplete (mirrors setupTests.ts)
            HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement, id: string) {
                if (id === '2d') {
                    (ctx as unknown as { canvas: HTMLCanvasElement }).canvas = this;
                    return ctx;
                }
                return null;
            };

            const { container } = render(
                <XYPad xValue={0.4} yValue={0.3} xLabel="Cutoff" yLabel="Reso" {...gestureProps()} size={100} />
            );

            // Opaque dark base is filled first across the full canvas before the gradient
            const firstFillRectIndex = ops.findIndex((entry) => entry.op === 'fillRect');
            expect(firstFillRectIndex).toBeGreaterThanOrEqual(0);
            expect(ops[firstFillRectIndex]!.args).toEqual(['#101218', 0, 0, 100, 100]);

            const gradientFillIndex = ops.findIndex(
                (entry, index) => index > firstFillRectIndex && entry.op === 'fillRect' && entry.args[0] === grad
            );
            expect(gradientFillIndex).toBeGreaterThan(firstFillRectIndex);

            // Labels are drawn after the puck arc so the puck never obscures them
            const puckArcIndex = ops.findIndex((entry) => entry.op === 'arc');
            const cutoffTextIndex = ops.findIndex((entry) => entry.op === 'fillText' && entry.args[0] === 'Cutoff');
            const resoTextIndex = ops.findIndex((entry) => entry.op === 'fillText' && entry.args[0] === 'Reso');

            expect(puckArcIndex).toBeGreaterThanOrEqual(0);
            expect(cutoffTextIndex).toBeGreaterThan(puckArcIndex);
            expect(resoTextIndex).toBeGreaterThan(puckArcIndex);

            // High-contrast 10px font and dark backing pill drawn right before each label
            expect(ops[cutoffTextIndex]!.args[1]).toBe('500 10px system-ui');
            expect(ops[cutoffTextIndex]!.args[2]).toBe('#f1f5f9');
            expect(ops[cutoffTextIndex - 1]!.op).toBe('fillRect');
            expect(ops[cutoffTextIndex - 1]!.args[0]).toBe('rgba(10, 12, 16, 0.82)');

            expect(ops[resoTextIndex]!.args[1]).toBe('500 10px system-ui');
            expect(ops[resoTextIndex]!.args[2]).toBe('#f1f5f9');
            expect(ops[resoTextIndex - 1]!.op).toBe('fillRect');
            expect(ops[resoTextIndex - 1]!.args[0]).toBe('rgba(10, 12, 16, 0.82)');

            // Readable destination percentage readout beneath the canvas
            const readout = container.querySelector('[aria-live="polite"]');
            expect(readout).not.toBeNull();
            expect(readout!.textContent).toContain('Cutoff');
            expect(readout!.textContent).toContain('40%');
            expect(readout!.textContent).toContain('Reso');
            expect(readout!.textContent).toContain('30%');
        });
    });
});
