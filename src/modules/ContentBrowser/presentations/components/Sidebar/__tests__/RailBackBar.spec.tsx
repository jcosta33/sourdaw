import { render, screen, fireEvent } from '@testing-library/react';
import { Piano } from 'lucide-react';
import { describe, it, expect, vi } from 'vitest';

import { RailBackBar } from '../RailBackBar';

describe('RailBackBar', () => {
    it('should render title and invoke onBack', () => {
        const onBack = vi.fn();
        render(<RailBackBar title="Presets" onBack={onBack} icon={Piano} />);
        expect(screen.getByText('Presets')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Presets, back' }));
        expect(onBack).toHaveBeenCalledTimes(1);
    });

    it('draws the key in the name tone at rest and in the primary tone under the pointer', () => {
        render(<RailBackBar title="Presets" onBack={vi.fn()} />);
        const key = screen.getByRole('button', { name: 'Presets, back' });

        expect(key).toHaveClass('text-text-name', 'hover:text-text-primary');
        expect(key).not.toHaveClass('text-foreground');
    });
});
