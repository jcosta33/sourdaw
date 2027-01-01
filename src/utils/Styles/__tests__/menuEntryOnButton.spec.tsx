import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { MENU_ENTRY_CLASS_NAME } from '#/utils/Styles/menuShape';
import { menuBtnClass } from '#/utils/UI/contextMenuStyles';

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

    it('shows a disabled entry by its label colour, never by the Button base opacity', () => {
        render(
            <Button variant="bare" size="bare" className={MENU_ENTRY_CLASS_NAME} disabled>
                Delete chord
            </Button>
        );

        const entry = screen.getByRole('button', { name: 'Delete chord' });
        expect(entry).toHaveClass('disabled:text-label-unavailable', 'disabled:opacity-100');
        expect(entry).not.toHaveClass('disabled:opacity-50');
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

    it('hands a disabled menu button and its contents to the system grey under forced colours', () => {
        render(
            <Button variant="bare" size="bare" className={menuBtnClass} disabled>
                Delete chord
            </Button>
        );

        expect(screen.getByRole('button', { name: 'Delete chord' })).toHaveClass(
            'forced-colors:disabled:text-[GrayText]',
            'forced-colors:disabled:[&_*]:text-[GrayText]'
        );
    });
});
