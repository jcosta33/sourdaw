import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { bacteriaStore } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const UNCONNECTED = "Doesn't change the sound yet, and your drawing isn't kept.";

describe('BacteriaPanel Shapes info icons', () => {
    beforeEach(() => {
        bacteriaStore.set({});
    });

    it.each([
        { title: 'Drive curve', fact: "Shapes this band's Drive when its type is Custom. Double-click to reset." },
        { title: 'Drawn LFO', fact: UNCONNECTED },
        { title: 'Step pattern', fact: UNCONNECTED },
        { title: 'Spectral gate', fact: UNCONNECTED },
    ])('says beside the $title title, on keyboard focus, what its drawing does', ({ title, fact }) => {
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
        expect(screen.getByRole('tooltip')).toHaveTextContent(fact);
        expect(within(group).getByRole('heading')).toHaveAccessibleName(title);
    });
});
