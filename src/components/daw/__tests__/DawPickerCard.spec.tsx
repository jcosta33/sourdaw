import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawPickerCard } from '../DawPickerCard';

describe('DawPickerCard', () => {
    it('should render media heading description meta action', () => {
        render(
            <DawPickerCard
                media={<div data-testid="med">img</div>}
                heading="Pack"
                meta={<span>m</span>}
                description="desc"
                action={<button type="button">go</button>}
            />
        );
        expect(screen.getByTestId('med')).toBeInTheDocument();
        expect(screen.getByText('Pack')).toBeInTheDocument();
        expect(screen.getByText('desc')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'go' })).toBeInTheDocument();
    });

    it('draws its heading in the name tone at rest and in the primary tone under the pointer', () => {
        const { container } = render(<DawPickerCard heading="Pack" />);

        expect(container.firstElementChild).toHaveClass('group');
        expect(screen.getByText('Pack')).toHaveClass('text-text-name', 'group-hover:text-text-primary');
    });
});
