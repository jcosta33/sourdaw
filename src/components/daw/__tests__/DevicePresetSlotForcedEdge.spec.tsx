import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DevicePresetSlot } from '../DevicePresetSlot';

// Forced colours drop the slot's recess, so the forced edge is what draws its box.
const FORCED_EDGE_TOKENS = FORCED_EDGE_CLASS_NAME.split(' ');

describe('DevicePresetSlot forced edge', () => {
    it.each([{ width: undefined }, { width: 'compact' as const }])(
        'draws the forced edge on the box that holds the name and both step keys ($width)',
        ({ width }) => {
            render(
                <DevicePresetSlot
                    name="Warm Pad"
                    previousLabel="Previous preset"
                    nextLabel="Next preset"
                    width={width}
                    onPrevious={() => undefined}
                    onNext={() => undefined}
                />
            );
            const box = screen.getByText('Warm Pad').parentElement;

            expect(box).toHaveClass('daw-recess', ...FORCED_EDGE_TOKENS);
            expect(box).toContainElement(screen.getByRole('button', { name: 'Previous preset' }));
            expect(box).toContainElement(screen.getByRole('button', { name: 'Next preset' }));
        }
    );

    it('leaves the step keys their own forced focus', () => {
        render(
            <DevicePresetSlot
                name="Warm Pad"
                previousLabel="Previous preset"
                nextLabel="Next preset"
                onPrevious={() => undefined}
                onNext={() => undefined}
            />
        );

        for (const key of screen.getAllByRole('button')) {
            expect(key).not.toHaveClass('forced-colors:outline-[ButtonBorder]');
        }
    });
});
