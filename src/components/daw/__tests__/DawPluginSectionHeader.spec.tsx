import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawPluginSectionHeader } from '../DawPluginSectionHeader';

describe('DawPluginSectionHeader', () => {
    it('should render title and actions', () => {
        render(<DawPluginSectionHeader title="Macros" actions={<button type="button">add</button>} size="xs" />);
        expect(screen.getByText('Macros')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'add' })).toBeInTheDocument();
    });

    it.each(['sm', 'xs'] as const)('rests the %s title in the name tone until a caller gives it a colour', (size) => {
        const { rerender } = render(<DawPluginSectionHeader title="Macros" size={size} />);

        expect(screen.getByText('Macros')).toHaveClass('text-text-name');

        rerender(<DawPluginSectionHeader title="Macros" size={size} titleClassName="text-muted-foreground" />);

        expect(screen.getByText('Macros')).toHaveClass('text-muted-foreground');
        expect(screen.getByText('Macros')).not.toHaveClass('text-text-name');
    });
});
