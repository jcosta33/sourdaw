import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TransformPad } from '../TransformPad';

const applyMorphedPatchMock = vi.hoisted(() => vi.fn());
const bilinearPatchMock = vi.hoisted(() => vi.fn());

vi.mock('../../../useCases/presetMorph/applyMorphedPatch', () => ({
    applyMorphedPatch: applyMorphedPatchMock,
}));

vi.mock('../../../useCases/presetMorph/bilinearPatch', () => ({
    bilinearPatch: bilinearPatchMock,
}));

vi.mock('../../../useCases/fermenterQueries/helpers', () => ({
    FERMENTER_PRESETS: [
        {
            id: 'fermenter-init',
            name: 'Fermenter — Init',
            devices: [{ parameterValues: { oscLevel: 0.5, macro0: 0.1 } }],
        },
        {
            id: 'fermenter-supersaw',
            name: 'Fermenter — Supersaw',
            devices: [{ parameterValues: { oscCoarse: 12, macro7: 0.9 } }],
        },
        {
            id: 'fermenter-dark-drone',
            name: 'Fermenter — Dark Drone',
            devices: [{ parameterValues: { oscEngine: 2 } }],
        },
        {
            id: 'fermenter-acid-bass',
            name: 'Fermenter — Acid Bass',
            devices: [{ parameterValues: { macro3: 0.5, unknownKey: 'ignored' } }],
        },
    ],
}));

describe('TransformPad', () => {
    const mockDeviceId = 'device-123';
    let originalGetContext: typeof HTMLCanvasElement.prototype.getContext;

    beforeEach(() => {
        originalGetContext = HTMLCanvasElement.prototype.getContext;
        vi.clearAllMocks();
        bilinearPatchMock.mockReturnValue({ name: 'Morphed', cutoff: 800 });
    });

    afterEach(() => {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
        vi.restoreAllMocks();
    });

    it('renders the scene-morph header and a 160x160 canvas', () => {
        render(<TransformPad deviceId={mockDeviceId} />);
        expect(screen.getByText(/Scene morph/i)).toBeInTheDocument();
        expect(screen.getByText(/Four corners/i)).toBeInTheDocument();
        const canvas = document.querySelector('canvas')!;
        expect(canvas.style.width).toBe('160px');
        expect(canvas.style.height).toBe('160px');
    });

    it('parses corner presets from their parameterValues: numeric patch keys and macro keys', () => {
        // presetToPatch is module-private, but bilinearPatch receives the four
        // parsed corner patches. Inspecting its call args verifies the parse.
        render(<TransformPad deviceId={mockDeviceId} />);
        const canvas = document.querySelector('canvas')!;

        // A pointer-down triggers applyPosition → bilinearPatch with the corners.
        fireEvent.pointerDown(canvas, { clientX: 80, clientY: 80, pointerId: 1 });

        expect(bilinearPatchMock).toHaveBeenCalledTimes(1);
        const calls = bilinearPatchMock.mock.calls[0] as unknown as Array<
            Record<string, unknown> & { macros: number[] }
        >;
        const c0 = calls[0]!;
        const c1 = calls[1]!;
        const c2 = calls[2]!;
        const c3 = calls[3]!;
        // Init: oscLevel applied, macro0 applied
        expect(c0.oscLevel).toBe(0.5);
        expect(c0.macros[0]).toBe(0.1);
        expect(c0.name).toBe('Fermenter — Init');
        // Supersaw: oscCoarse + macro7
        expect(c1.oscCoarse).toBe(12);
        expect(c1.macros[7]).toBe(0.9);
        // Dark Drone: oscEngine
        expect(c2.oscEngine).toBe(2);
        // Acid Bass: macro3 applied, unknownKey ignored
        expect(c3.macros[3]).toBe(0.5);
        expect(c3.unknownKey).toBeUndefined();
    });

    it('morphs the patch and applies it to the device on pointer down', () => {
        render(<TransformPad deviceId={mockDeviceId} />);
        const canvas = document.querySelector('canvas')!;

        fireEvent.pointerDown(canvas, { clientX: 120, clientY: 40, pointerId: 1 });

        // bilinearPatch receives (corners..., x, y) where x/y are clamped 0..1
        const call = bilinearPatchMock.mock.calls[0]!;
        expect(call[4]).toBeGreaterThan(0);
        expect(call[5]).toBeGreaterThanOrEqual(0);
        // applyMorphedPatch receives (deviceId, morphedPatch); applyPosition
        // overrides the morphed name to 'Transform'.
        expect(applyMorphedPatchMock).toHaveBeenCalledWith(
            mockDeviceId,
            expect.objectContaining({ name: 'Transform' })
        );
    });

    it('continues morphing while dragging (pointerMove) and stops on pointerUp', () => {
        render(<TransformPad deviceId={mockDeviceId} />);
        const canvas = document.querySelector('canvas')!;

        fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
        const callsAfterDown = applyMorphedPatchMock.mock.calls.length;

        // Move while dragging → more morphs
        fireEvent.pointerMove(canvas, { clientX: 50, clientY: 50, pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 100, pointerId: 1 });
        expect(applyMorphedPatchMock.mock.calls.length).toBeGreaterThan(callsAfterDown);

        // Release → cursor returns to grab
        fireEvent.pointerUp(canvas);
        expect(canvas.style.cursor).toBe('grab');

        // Move after release → no new morphs
        const callsAfterUp = applyMorphedPatchMock.mock.calls.length;
        fireEvent.pointerMove(canvas, { clientX: 20, clientY: 20, pointerId: 1 });
        expect(applyMorphedPatchMock.mock.calls.length).toBe(callsAfterUp);
    });

    it('clears the dragging cursor on pointerCancel', () => {
        render(<TransformPad deviceId={mockDeviceId} />);
        const canvas = document.querySelector('canvas')!;

        fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
        expect(canvas.style.cursor).toBe('grabbing');

        fireEvent.pointerCancel(canvas);
        expect(canvas.style.cursor).toBe('grab');
    });

    it('clamps pointer coordinates to the 0..1 range', () => {
        render(<TransformPad deviceId={mockDeviceId} />);
        const canvas = document.querySelector('canvas')!;

        // Pointer far outside the canvas (negative / over-size) clamps to 0 / 1.
        fireEvent.pointerDown(canvas, { clientX: -500, clientY: 9999, pointerId: 1 });
        const call = bilinearPatchMock.mock.calls[bilinearPatchMock.mock.calls.length - 1]!;
        expect(call[4]).toBe(0); // x clamped to 0
        expect(call[5]).toBe(1); // y clamped to 1
    });

    it('renders legible corner labels over an opaque dark base and updates the blend readout', () => {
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
        // @ts-expect-error — jsdom stub covers only the '2d' path; overloaded return type intentionally incomplete
        HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement, id: string) {
            if (id === '2d') {
                (ctx as unknown as { canvas: HTMLCanvasElement }).canvas = this;
                return ctx;
            }
            return null;
        };

        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
            width: 160,
            height: 160,
            left: 0,
            top: 0,
            right: 160,
            bottom: 160,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });

        const { container } = render(<TransformPad deviceId={mockDeviceId} />);

        // Header uses readable 10px text without /55 fading
        const header = screen.getByText('Four corners');
        expect(header.className).toContain('text-[10px]');
        expect(header.className).not.toContain('text-muted-foreground/55');

        // Opaque dark base is painted before the diagonal gradient
        const firstFillRectIndex = ops.findIndex((entry) => entry.op === 'fillRect');
        expect(firstFillRectIndex).toBeGreaterThanOrEqual(0);
        expect(ops[firstFillRectIndex]!.args).toEqual(['#101218', 0, 0, 160, 160]);

        const gradientFillIndex = ops.findIndex(
            (entry, index) => index > firstFillRectIndex && entry.op === 'fillRect' && entry.args[0] === grad
        );
        expect(gradientFillIndex).toBeGreaterThan(firstFillRectIndex);

        // Full stripped corner labels drawn after the puck arc with high-contrast 10px font
        const puckArcIndex = ops.findIndex((entry) => entry.op === 'arc');
        expect(puckArcIndex).toBeGreaterThanOrEqual(0);

        for (const label of ['Init', 'Supersaw', 'Dark Drone', 'Acid Bass']) {
            const labelIndex = ops.findIndex((entry) => entry.op === 'fillText' && entry.args[0] === label);
            expect(labelIndex).toBeGreaterThan(puckArcIndex);
            expect(ops[labelIndex]!.args[1]).toBe('500 10px system-ui');
            expect(ops[labelIndex]!.args[2]).toBe('#f1f5f9');
        }

        // Initial center position (0.5, 0.5) shows 25% for each corner
        const readout = container.querySelector('[aria-live="polite"]');
        expect(readout).not.toBeNull();
        expect(readout!.textContent).toContain('Init');
        expect(readout!.textContent).toContain('Supersaw');
        expect(readout!.textContent).toContain('Dark Drone');
        expect(readout!.textContent).toContain('Acid Bass');
        expect(readout!.textContent.match(/25%/g)).toHaveLength(4);

        const canvas = document.querySelector('canvas')!;
        // Drag to top-left (0, 0) → Init 100%
        fireEvent.pointerDown(canvas, { clientX: 0, clientY: 0, pointerId: 1 });
        expect(readout!.textContent).toContain('Init100%');

        // Drag to top-right (160, 0) → Supersaw 100%
        fireEvent.pointerMove(canvas, { clientX: 160, clientY: 0, pointerId: 1 });
        expect(readout!.textContent).toContain('Supersaw100%');

        // The dominant corner is filled, not only brighter.
        const row = (name: string) => within(readout as HTMLElement).getByText(name).parentElement;
        expect(row('Supersaw')).toHaveClass('bg-choice-fill', 'daw-forced-on');
        expect(row('Init')).not.toHaveClass('bg-choice-fill');
    });
});
