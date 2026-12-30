/** The velocity type-in box on a short panel, matched against the box the shared slider really opens. */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { stylesheetRules } from '../../../../../styles/testing/mainStylesheetRules';
import { VirtualKeyboardToolbar } from '../virtualKeyboard/VirtualKeyboardToolbar';

describe('velocity entry on a short panel', () => {
    it('opens the type-in box over the slider cap, inside the panel', () => {
        render(
            <TooltipProvider>
                <VirtualKeyboardToolbar liveNoteStatus={null} octave={4} velocity={100} />
            </TooltipProvider>
        );

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Note velocity' }));
        const entry = screen.getByRole('textbox');

        const rules = stylesheetRules().filter(
            ({ selector, conditional }) =>
                conditional.includes('@container virtual-keyboard (height < 108px)') && entry.matches(selector)
        );
        expect(rules.flatMap((rule) => rule.declarations)).toContainEqual({ property: 'top', value: '-2px' });
    });
});
