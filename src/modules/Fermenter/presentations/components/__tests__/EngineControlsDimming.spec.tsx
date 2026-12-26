import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { SourceRow } from '../SourceRow';

// The suite's tooltip stub prints every reason at rest; these cases are about when it shows.
vi.unmock('#/components/ui/tooltip');

type OnParam = Parameters<typeof SourceRow>[0]['onParam'];

function renderRow(overrides: Partial<FermenterPatch>) {
    const onParam = vi.fn<OnParam>();
    render(<SourceRow patch={{ ...DEFAULT_PATCH, ...overrides }} onParam={onParam} />, { wrapper: TooltipProvider });
    return onParam;
}

const knob = (name: string) => screen.getByRole('slider', { name });
/** The dial, which is all of a dimmed knob that fades. */
const dial = (name: string) => knob(name).querySelector('.rounded-full');

describe("the engines' dimmed controls", () => {
    it.each([
        [
            'FM depth',
            { oscEngine: 2, fmAlgorithm: 3 },
            'Depth has no effect when no operator modulates another.',
            'fmModAmount',
            1.01,
        ],
        [
            'Additive tilt',
            { oscEngine: 5, additivePartials: 2 },
            'Tilt needs at least 3 partials.',
            'additiveTilt',
            0.1,
        ],
        [
            'Additive odd emphasis',
            { oscEngine: 5, additivePartials: 1 },
            'Odd needs at least 2 partials.',
            'additiveOdd',
            0.01,
        ],
    ])('dims %s, says why on focus and can still be set', async (name, patch, reason, paramId, up) => {
        const onParam = renderRow(patch);
        const control = knob(name);

        expect(dial(name)).toHaveClass('opacity-45');
        expect(control).not.toHaveAttribute('aria-disabled');
        expect(control).toHaveAccessibleDescription(reason);

        act(() => control.focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);

        fireEvent.keyDown(control, { key: 'ArrowUp' });
        expect(onParam).toHaveBeenLastCalledWith(paramId, expect.closeTo(up, 5));
    });

    it.each([
        ['FM depth', { oscEngine: 2, fmAlgorithm: 0 }],
        ['Additive tilt', { oscEngine: 5, additivePartials: 3 }],
        ['Additive odd emphasis', { oscEngine: 5, additivePartials: 2 }],
    ])('leaves %s live where it changes the sound', (name, patch) => {
        renderRow(patch);

        expect(dial(name)).not.toHaveClass('opacity-45');
        expect(knob(name)).not.toHaveAccessibleDescription();
    });

    it('dims no operator ratio where its level is 0', () => {
        renderRow({ oscEngine: 2, fmLevel2: 0 });

        expect(dial('Operator 2 ratio')).not.toHaveClass('opacity-45');
    });
});
