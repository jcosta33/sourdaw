import { createPortal } from 'react-dom';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '#/components/ui/tooltip';

import { isFromOutsideElement } from '../isFromOutsideElement';

// The suite stubs tooltips out; where a real one is drawn is what is asked about here.
vi.unmock('#/components/ui/tooltip');

const hint = (
    <Tooltip open>
        <TooltipTrigger>Key</TooltipTrigger>
        <TooltipContent>Hint</TooltipContent>
    </Tooltip>
);

describe('isFromOutsideElement', () => {
    it.each([
        ['a control in the element', false, hint],
        ['a control in what the element draws elsewhere', true, createPortal(hint, document.body)],
    ])('reads the tooltip of %s as from outside: %s', (_owner, expected, child) => {
        const readings: boolean[] = [];
        render(
            <TooltipProvider>
                <div onContextMenu={(event) => readings.push(isFromOutsideElement(event))}>{child}</div>
            </TooltipProvider>
        );

        fireEvent.contextMenu(screen.getByRole('tooltip'));

        expect(readings).toEqual([expected]);
    });
});
