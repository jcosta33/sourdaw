import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { bacteriaStore } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const FACT = "Doesn't change the sound yet, and your drawing isn't kept.";

describe('BacteriaPanel Shapes info icons', () => {
    beforeEach(() => {
        bacteriaStore.set({});
    });

    it.each(['Drive curve', 'Drawn LFO', 'Step pattern', 'Spectral gate'])(
        'says beside the %s title, on keyboard focus, that drawing has no effect yet',
        (title) => {
            render(
                <TooltipProvider>
                    <BacteriaPanel deviceId="dev-1" />
                </TooltipProvider>
            );
            fireEvent.click(screen.getByRole('tab', { name: 'Shapes' }));
            const group = screen.getByRole('group', { name: title });
            const icon = within(group).getByRole('button', { name: `About ${title}` });

            fireEvent.keyDown(document.body, { key: 'Tab' });
            act(() => icon.focus());

            expect(icon).toHaveFocus();
            expect(icon).not.toHaveAttribute('tabindex', '-1');
            expect(screen.getByRole('tooltip')).toHaveTextContent(FACT);
            expect(within(group).getByRole('heading')).toHaveAccessibleName(title);
        }
    );
});
