import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawGridHeaderCell } from '../DawGridHeaderCell';

describe('DawGridHeaderCell', () => {
    it('should apply accent border color when accentColor is set', () => {
        render(<DawGridHeaderCell accentColor="#f00">A1</DawGridHeaderCell>);
        const cell = screen.getByText('A1');
        expect(cell).toHaveStyle({ borderTopColor: '#f00' });
    });

    it('draws the column heading in the name tone', () => {
        render(<DawGridHeaderCell>A1</DawGridHeaderCell>);

        expect(screen.getByText('A1')).toHaveClass('text-text-name');
    });
});
