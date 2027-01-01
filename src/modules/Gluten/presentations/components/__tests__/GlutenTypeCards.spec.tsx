import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { GlutenTypeCards } from '../GlutenTypeCards';

describe('GlutenTypeCards', () => {
    it('stands inside the line that goes round a group of keys', () => {
        render(<GlutenTypeCards chosen="vca" onChoose={vi.fn()} />);

        expect(screen.getByRole('group', { name: 'Primary topology' })).toHaveClass(
            ...KEY_GROUP_LINE_CLASS_NAME.split(' ')
        );
    });

    it('brightens only the name of an unchosen card under the pointer', () => {
        render(<GlutenTypeCards chosen="vca" onChoose={vi.fn()} />);
        const card = screen.getByRole('button', { name: 'Opto' });

        expect(card).toHaveClass('group', 'hover:bg-choice-fill-hover');
        expect(card).not.toHaveClass('hover:text-choice');
        expect(screen.getByText('Opto')).toHaveClass('group-hover:text-choice');
        expect(screen.getByText('Slow glow and easy leveling.').className).not.toContain('hover');
    });

    it('leaves the chosen card as it is under the pointer', () => {
        render(<GlutenTypeCards chosen="vca" onChoose={vi.fn()} />);

        expect(screen.getByRole('button', { name: 'VCA' }).className).not.toContain('hover');
        expect(screen.getByText('Clean glue and disciplined pull.')).toHaveClass('text-text-secondary');
    });
});
