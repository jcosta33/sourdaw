import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { FieldGroup, ToggleRow } from '../preferencesShared';

describe('FieldGroup', () => {
    it('renders its label and children', () => {
        render(
            <FieldGroup label="Buffer Size">
                <span>256 samples</span>
            </FieldGroup>
        );

        expect(screen.getByText('Buffer Size')).toBeInTheDocument();
        expect(screen.getByText('256 samples')).toBeInTheDocument();
    });
});

describe('ToggleRow', () => {
    it('reflects the current value via aria-checked', () => {
        render(<ToggleRow label="Colorblind Mode" value={true} onChange={vi.fn()} />);

        expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    });

    it('calls onChange with the inverted value when clicked', () => {
        const onChange = vi.fn();
        render(<ToggleRow label="Colorblind Mode" value={false} onChange={onChange} />);

        fireEvent.click(screen.getByRole('switch'));

        expect(onChange).toHaveBeenCalledWith(true);
    });

    it('calls onChange(false) when currently on and clicked', () => {
        const onChange = vi.fn();
        render(<ToggleRow label="Colorblind Mode" value={true} onChange={onChange} />);

        fireEvent.click(screen.getByRole('switch'));

        expect(onChange).toHaveBeenCalledWith(false);
    });
});
