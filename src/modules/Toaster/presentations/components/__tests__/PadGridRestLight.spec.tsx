import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type SixteenLevelsTarget } from '../../../models/SixteenLevelsTarget';
import { createDefaultKit, type PadState } from '../../../models/ToasterKit';
import { PadGrid } from '../PadGrid';

function renderPads(changes: Record<number, Partial<PadState>>, sixteenLevelsTarget?: SixteenLevelsTarget): void {
    const pads = createDefaultKit().pads.map((pad, index) => ({ ...pad, ...changes[index] }));
    render(
        <PadGrid
            pads={pads}
            selectedIndex={0}
            onSelectPad={vi.fn()}
            onTriggerPad={vi.fn()}
            sixteenLevelsTarget={sixteenLevelsTarget}
        />
    );
}

function restingLight(index: number): Element | null {
    return screen.getByTestId(`toaster-pad-${index}`).querySelector('[data-pad-rest]');
}

describe("a pad's resting light", () => {
    it('is on under a pad that is not muted and gone under a muted one', () => {
        renderPads({ 1: { muted: true } });

        expect(restingLight(0)).toHaveClass('toaster-pad-rest');
        expect(restingLight(1)).toBeNull();
    });

    it('is gone from every level when the chosen drum is muted in 16 Levels', () => {
        renderPads({ 0: { muted: true } }, 'velocity');

        expect(restingLight(0)).toBeNull();
        expect(restingLight(15)).toBeNull();
    });
});
