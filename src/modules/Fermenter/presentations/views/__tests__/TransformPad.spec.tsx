import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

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

const NAMES = ['Init', 'Supersaw', 'Dark Drone', 'Acid Bass'];

// The pad is 200 by 200 here, so its resting dot is at (100, 100).
function renderPad(): HTMLElement {
    render(<TransformPad deviceId="device-123" />);
    const pad = screen.getByRole('group', { name: 'Scene morph' });
    pad.getBoundingClientRect = () => new DOMRect(0, 0, 200, 200);
    return pad;
}

function part(pad: HTMLElement, selector: string): HTMLElement {
    const found = pad.querySelector<HTMLElement>(selector);
    if (!found) {
        throw new Error(`Expected the pad part ${selector}`);
    }
    return found;
}

const corner = (pad: HTMLElement, name: string) => part(pad, `[data-scene-corner="${name}"]`);
const cornerTexts = (pad: HTMLElement) => NAMES.map((name) => corner(pad, name).textContent);
const spoken = (pad: HTMLElement) => part(pad, '[aria-live="polite"]').textContent;

describe('TransformPad', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        bilinearPatchMock.mockReturnValue({ name: 'Morphed', cutoff: 800 });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('takes the spare height, at least 200px, and names its four corners without writing', () => {
        const pad = renderPad();

        expect(pad).toHaveClass('flex-1', 'min-h-[200px]', 'w-full', 'daw-screen');
        expect(pad).toHaveAccessibleDescription(
            'Pointer control. From the top left, the corners are Init, Supersaw, Dark Drone, Acid Bass.'
        );
        expect(cornerTexts(pad)).toEqual(NAMES);
        expect(spoken(pad)).toBe('');
        expect(part(pad, '[data-pad-puck]')).toHaveClass('border-2');
        expect(part(pad, '[data-pad-puck]')).not.toHaveClass('bg-accent-lavender');
        expect(applyMorphedPatchMock).not.toHaveBeenCalled();
    });

    it('parses corner presets from their parameterValues: numeric patch keys and macro keys', () => {
        // presetToPatch is module-private, but bilinearPatch receives the four
        // parsed corner patches. Inspecting its call args verifies the parse.
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: 40, clientY: 40, pointerId: 1 });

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
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: 150, clientY: 50, pointerId: 1 });

        // bilinearPatch receives (corners..., x, y) with y counted from the top.
        const call = bilinearPatchMock.mock.calls[0]!;
        expect(call.slice(4)).toEqual([0.75, 0.25]);
        expect(applyMorphedPatchMock).toHaveBeenCalledWith(
            'device-123',
            expect.objectContaining({ name: 'Transform' })
        );
    });

    it('leaves the sound alone when the resting dot is only pressed', () => {
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: 103, clientY: 98, pointerId: 1 });
        fireEvent.pointerUp(pad, { clientX: 103, clientY: 98, pointerId: 1 });

        expect(applyMorphedPatchMock).not.toHaveBeenCalled();
        expect(cornerTexts(pad)).toEqual(NAMES);
    });

    it('continues morphing while dragging and stops on pointerUp', () => {
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: 10, clientY: 10, pointerId: 1 });
        fireEvent.pointerMove(pad, { clientX: 50, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(pad, { clientX: 50, clientY: 50, pointerId: 1 });
        fireEvent.pointerMove(pad, { clientX: 20, clientY: 20, pointerId: 1 });

        expect(applyMorphedPatchMock).toHaveBeenCalledTimes(2);
    });

    it('ends the drag on pointerCancel and puts the dot back', () => {
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: 10, clientY: 10, pointerId: 1 });
        fireEvent.pointerCancel(pad, { pointerId: 1 });
        const writes = applyMorphedPatchMock.mock.calls.length;
        fireEvent.pointerMove(pad, { clientX: 100, clientY: 100, pointerId: 1 });

        expect(applyMorphedPatchMock).toHaveBeenCalledTimes(writes);
        expect(part(pad, '[data-pad-puck]')).toHaveClass('border-2');
        expect(cornerTexts(pad)).toEqual(NAMES);
    });

    it('clamps pointer coordinates to the 0..1 range', () => {
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: -500, clientY: 9999, pointerId: 1 });

        expect(bilinearPatchMock.mock.calls[0]!.slice(4)).toEqual([0, 1]);
    });

    it('shows each share under its name, the strongest brighter, and speaks them on release', () => {
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: 0, clientY: 0, pointerId: 1 });
        expect(cornerTexts(pad)).toEqual(['Init100%', 'Supersaw0%', 'Dark Drone0%', 'Acid Bass0%']);
        fireEvent.pointerMove(pad, { clientX: 200, clientY: 0, pointerId: 1 });
        expect(cornerTexts(pad)).toEqual(['Init0%', 'Supersaw100%', 'Dark Drone0%', 'Acid Bass0%']);
        expect(corner(pad, 'Supersaw')).toHaveClass('text-text-primary');
        expect(corner(pad, 'Init')).toHaveClass('text-screen-label');
        expect(spoken(pad)).toBe('');

        fireEvent.pointerUp(pad, { clientX: 200, clientY: 0, pointerId: 1 });

        expect(spoken(pad)).toBe('Init 0%, Supersaw 100%, Dark Drone 0%, Acid Bass 0%');
        expect(part(pad, '[data-pad-puck]')).toHaveClass('bg-accent-lavender');
    });

    it.each(THEMES)('keeps names, shares and the hollow dot visible on the screen in the %s theme', (theme) => {
        const screenColour = readThemeToken(theme, '--color-screen');
        const against = (token: string) => contrastRatio(readThemeToken(theme, token), screenColour);

        expect(against('--color-screen-label')).toBeGreaterThanOrEqual(4.5);
        expect(against('--color-text-primary')).toBeGreaterThanOrEqual(4.5);
        expect(against('--color-accent-lavender')).toBeGreaterThanOrEqual(3);
    });
});
