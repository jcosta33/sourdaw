import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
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
/** The pad's description as a screen reader reading through the panel meets it. */
const readable = (pad: HTMLElement) => part(pad, `[id="${pad.getAttribute('aria-describedby') ?? ''}"]`);

const AT_REST =
    'From the top left, the corners are Init, Supersaw, Dark Drone, Acid Bass. The pad’s place is not applied to the sound.';

describe('TransformPad', () => {
    // The pad writes only into an open project, so each case opens one.
    beforeEach(async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        vi.clearAllMocks();
        bilinearPatchMock.mockReturnValue({ name: 'Morphed', cutoff: 800 });
        applyMorphedPatchMock.mockReturnValue(true);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('takes the spare height, at least 200px, and names its four corners without writing', () => {
        const pad = renderPad();

        expect(pad).toHaveClass('flex-1', 'min-h-[200px]', 'w-full', 'daw-screen');
        expect(pad).toHaveAccessibleDescription(AT_REST);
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

    it('keeps its place not applied when the morph write is refused', () => {
        applyMorphedPatchMock.mockReturnValue(false);
        const pad = renderPad();

        fireEvent.pointerDown(pad, { clientX: 150, clientY: 50, pointerId: 1 });

        expect(applyMorphedPatchMock).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('slider', { name: 'Scene morph X' })).toHaveAttribute(
            'aria-valuetext',
            'Left to right 50%, not applied'
        );
        expect(part(pad, '[data-pad-puck]')).toHaveClass('border-2');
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
        renderPad();
        // The words "Not applied" are small text in the label colour, so the label ratio below holds them too.
        expect(screen.getByText('Not applied')).toHaveClass('text-screen-label', 'text-[11px]');
        const screenColour = readThemeToken(theme, '--color-screen');
        const against = (token: string) => contrastRatio(readThemeToken(theme, token), screenColour);

        expect(against('--color-screen-label')).toBeGreaterThanOrEqual(4.5);
        expect(against('--color-text-primary')).toBeGreaterThanOrEqual(4.5);
        expect(against('--color-accent-lavender')).toBeGreaterThanOrEqual(3);
    });

    describe('the words “Not applied”', () => {
        const words = () => screen.queryByText('Not applied');

        it('stand at the bottom centre with the hollow dot, for sight only, one line up on a narrow pad', () => {
            const pad = renderPad();

            const shown = words();
            expect(shown).toHaveAttribute('aria-hidden', 'true');
            expect(shown?.closest('[aria-live]')).toBeNull();
            expect(shown).toHaveClass('left-1/2', '-translate-x-1/2', 'bottom-[21px]', '@[240px]:bottom-[7px]');
            expect(shown).toHaveClass('pointer-events-none');
            expect(pad).toHaveClass('@container');
            expect(part(pad, '[data-pad-puck]')).toHaveClass('border-2');
            expect(spoken(pad)).toBe('');
            // A screen reader hears it from the description alone.
            expect(pad).toHaveAccessibleDescription(AT_REST);
        });

        it('stand on the display’s own ground, over the middle line, so that the line stops at them', () => {
            const pad = renderPad();

            const shown = words()!;
            expect(shown).toHaveClass('bg-screen', '-my-0.5', 'p-0.5', 'forced-colors:bg-[Canvas]');
            const line = part(pad, '[data-pad-crosshair="x"]');
            expect(line.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        });

        it('go once a drag has applied the place, and come back when the drag is cancelled', () => {
            const pad = renderPad();

            fireEvent.pointerDown(pad, { clientX: 10, clientY: 10, pointerId: 1 });
            expect(words()).toBeNull();
            fireEvent.pointerCancel(pad, { pointerId: 1 });

            expect(words()).not.toBeNull();
            expect(spoken(pad)).toBe('');
        });

        it('go once a key has applied the place', () => {
            renderPad();

            fireEvent.keyDown(screen.getByRole('slider', { name: 'Scene morph X' }), { key: 'End' });

            expect(words()).toBeNull();
        });

        it('start the drag when a press on them reaches the pad', () => {
            renderPad();

            fireEvent.pointerDown(screen.getByText('Not applied'), { clientX: 100, clientY: 186, pointerId: 1 });

            expect(applyMorphedPatchMock).toHaveBeenCalledTimes(1);
            expect(words()).toBeNull();
        });
    });

    describe('keyboard', () => {
        const slider = (axis: 'X' | 'Y') => screen.getByRole('slider', { name: `Scene morph ${axis}` });
        const press = (axis: 'X' | 'Y', key: string, shiftKey = false) =>
            fireEvent.keyDown(slider(axis), { key, shiftKey });
        /** Where the last key asked the morph to go, `y` counted from the top. */
        const morphedAt = () => bilinearPatchMock.mock.lastCall!.slice(4) as [number, number];

        it('has one tab stop an axis, resting in the middle and not applied', () => {
            const pad = renderPad();

            expect(slider('X')).toHaveAttribute('tabindex', '0');
            expect(slider('Y')).toHaveAttribute('tabindex', '0');
            expect(slider('X')).toHaveAttribute('aria-orientation', 'horizontal');
            expect(slider('Y')).toHaveAttribute('aria-orientation', 'vertical');
            expect(slider('X')).toHaveAttribute('aria-valuemin', '0');
            expect(slider('X')).toHaveAttribute('aria-valuemax', '100');
            expect(slider('X')).toHaveAttribute('aria-valuenow', '50');
            expect(slider('X')).toHaveAttribute('aria-valuetext', 'Left to right 50%, not applied');
            expect(slider('Y')).toHaveAttribute('aria-valuetext', 'Bottom to top 50%, not applied');
            expect(pad.querySelector('[data-pad-halo]')).toBeNull();
        });

        it.each([
            ['X', 'ArrowRight', false, 0.51, 0.5, 'Left to right 51%'],
            ['X', 'ArrowUp', false, 0.51, 0.5, 'Left to right 51%'],
            ['X', 'ArrowLeft', false, 0.49, 0.5, 'Left to right 49%'],
            ['X', 'ArrowDown', false, 0.49, 0.5, 'Left to right 49%'],
            ['X', 'ArrowRight', true, 0.501, 0.5, 'Left to right 50.1%'],
            ['X', 'Home', false, 0, 0.5, 'Left to right 0%'],
            ['X', 'End', false, 1, 0.5, 'Left to right 100%'],
            ['Y', 'ArrowUp', false, 0.5, 0.49, 'Bottom to top 51%'],
            ['Y', 'ArrowRight', false, 0.5, 0.49, 'Bottom to top 51%'],
            ['Y', 'ArrowDown', false, 0.5, 0.51, 'Bottom to top 49%'],
            ['Y', 'ArrowLeft', false, 0.5, 0.51, 'Bottom to top 49%'],
            ['Y', 'ArrowDown', true, 0.5, 0.501, 'Bottom to top 49.9%'],
            ['Y', 'Home', false, 0.5, 1, 'Bottom to top 0%'],
            ['Y', 'End', false, 0.5, 0, 'Bottom to top 100%'],
        ] as const)('on the %s slider %s (Shift %s) morphs to %d, %d', (axis, key, shift, x, yDown, text) => {
            const pad = renderPad();

            press(axis, key, shift);

            expect(applyMorphedPatchMock).toHaveBeenCalledTimes(1);
            expect(morphedAt()[0]).toBeCloseTo(x, 6);
            expect(morphedAt()[1]).toBeCloseTo(yDown, 6);
            expect(slider(axis)).toHaveAttribute('aria-valuetext', text);
            expect(part(pad, '[data-pad-puck]')).toHaveClass('bg-accent-lavender');
            expect(pad.querySelector('[data-pad-halo]')).not.toBeNull();
        });

        it('writes nothing for an arrow at its end, and writes Home and End even there', () => {
            renderPad();
            press('X', 'End');
            applyMorphedPatchMock.mockClear();

            press('X', 'ArrowRight');
            press('X', 'ArrowUp', true);
            expect(applyMorphedPatchMock).not.toHaveBeenCalled();
            press('X', 'End');
            expect(applyMorphedPatchMock).toHaveBeenCalledTimes(1);

            press('Y', 'Home');
            applyMorphedPatchMock.mockClear();
            press('Y', 'ArrowDown');
            expect(applyMorphedPatchMock).not.toHaveBeenCalled();
            press('Y', 'Home');
            expect(applyMorphedPatchMock).toHaveBeenCalledTimes(1);
        });

        it('leaves other keys alone', () => {
            renderPad();

            const unhandled = press('X', 'Enter');

            expect(unhandled).toBe(true);
            expect(applyMorphedPatchMock).not.toHaveBeenCalled();
        });

        it('ignores keys while a pointer holds the pad', () => {
            const pad = renderPad();
            fireEvent.pointerDown(pad, { clientX: 40, clientY: 40, pointerId: 1 });
            applyMorphedPatchMock.mockClear();

            press('X', 'End');
            expect(applyMorphedPatchMock).not.toHaveBeenCalled();
            expect(slider('X')).toHaveAttribute('aria-valuetext', 'Left to right 20%');

            fireEvent.pointerUp(pad, { clientX: 40, clientY: 40, pointerId: 1 });
            press('X', 'End');
            expect(applyMorphedPatchMock).toHaveBeenCalledTimes(1);
        });

        it('adds each corner’s share to the pad’s description once a key has moved it', () => {
            const pad = renderPad();
            expect(pad).toHaveAccessibleDescription(AT_REST);

            press('X', 'End');

            expect(pad).toHaveAccessibleDescription(
                'From the top left, the corners are Init 0%, Supersaw 50%, Dark Drone 0%, Acid Bass 50%.'
            );
            expect(spoken(pad)).toBe('');
        });

        it('draws the corner names at 11px, over the dot’s halo and under the dot', () => {
            const pad = renderPad();
            press('X', 'End');

            const halo = part(pad, '[data-pad-halo]');
            const puck = part(pad, '[data-pad-puck]');
            for (const name of NAMES) {
                const label = corner(pad, name);
                expect(label).toHaveClass('text-[11px]');
                expect(halo.compareDocumentPosition(label)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
                expect(label.compareDocumentPosition(puck)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
            }
        });

        it('leaves a key’s move to its slider, without a second announcement', () => {
            const pad = renderPad();
            press('X', 'ArrowRight');
            expect(spoken(pad)).toBe('');

            fireEvent.pointerDown(pad, { clientX: 0, clientY: 0, pointerId: 1 });
            fireEvent.pointerUp(pad, { clientX: 0, clientY: 0, pointerId: 1 });
            expect(spoken(pad)).toBe('Init 100%, Supersaw 0%, Dark Drone 0%, Acid Bass 0%');

            press('X', 'End');
            expect(spoken(pad)).toBe('');
        });
    });

    describe('what a screen reader can read and hears', () => {
        const toTopRight = { clientX: 200, clientY: 0, pointerId: 1 };
        const SHARES = 'Init 0%, Supersaw 100%, Dark Drone 0%, Acid Bass 0%';

        function release(pad: HTMLElement): void {
            fireEvent.pointerDown(pad, toTopRight);
            fireEvent.pointerUp(pad, toTopRight);
        }

        it('has the corners readable before the first touch, in a text that is not live', () => {
            const text = readable(renderPad());

            expect(text).toHaveTextContent(AT_REST);
            expect(text).toHaveClass('sr-only');
            expect(text.closest('[hidden], [aria-hidden="true"], [aria-live]')).toBeNull();
        });

        it('has the shares readable after a key’s step, though the live region says nothing', () => {
            const pad = renderPad();

            fireEvent.keyDown(screen.getByRole('slider', { name: 'Scene morph X' }), { key: 'End' });

            expect(readable(pad)).toHaveTextContent(
                'From the top left, the corners are Init 0%, Supersaw 50%, Dark Drone 0%, Acid Bass 50%.'
            );
            expect(readable(pad)).toHaveClass('sr-only');
            expect(spoken(pad)).toBe('');
        });

        it('empties the live region a second after a release, while the readable text keeps the shares', () => {
            vi.useFakeTimers();
            const pad = renderPad();
            release(pad);

            act(() => {
                vi.advanceTimersByTime(999);
            });
            expect(spoken(pad)).toBe(SHARES);
            act(() => {
                vi.advanceTimersByTime(1);
            });

            expect(spoken(pad)).toBe('');
            expect(readable(pad)).toHaveTextContent(`From the top left, the corners are ${SHARES}.`);
        });

        it('drops the sentence and its timer at the next press', () => {
            vi.useFakeTimers();
            const pad = renderPad();
            release(pad);
            const timers = vi.getTimerCount();

            fireEvent.pointerDown(pad, { ...toTopRight, pointerId: 2 });

            expect(spoken(pad)).toBe('');
            expect(vi.getTimerCount()).toBe(timers - 1);
        });
    });
});
