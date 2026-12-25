import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { MENU_ENTRY_CLASS_NAME } from '#/utils/Styles/menuShape';

describe('a menu entry rendered through the Button primitive', () => {
    it('starts its label at the left edge instead of centring it', () => {
        render(
            <Button variant="bare" size="bare" className={cn(MENU_ENTRY_CLASS_NAME, 'flex w-full items-center')}>
                Sine
            </Button>
        );

        const entry = screen.getByRole('button', { name: 'Sine' });
        expect(entry).toHaveClass('justify-start');
        expect(entry).not.toHaveClass('justify-center');
    });

    it('keeps an entry that asks for justify-between laid out between its label and trailing content', () => {
        render(
            <Button
                variant="bare"
                size="bare"
                className={cn(MENU_ENTRY_CLASS_NAME, 'flex w-full items-center justify-between')}
            >
                Sawtooth
            </Button>
        );

        const entry = screen.getByRole('button', { name: 'Sawtooth' });
        expect(entry).toHaveClass('justify-between');
        expect(entry).not.toHaveClass('justify-start');
        expect(entry).not.toHaveClass('justify-center');
    });
});
