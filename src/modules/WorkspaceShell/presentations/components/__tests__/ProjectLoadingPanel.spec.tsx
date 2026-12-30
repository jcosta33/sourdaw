import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ProjectLoadingPanel } from '../ProjectLoadingPanel';

describe('ProjectLoadingPanel', () => {
    it('says which project is being prepared', () => {
        render(<ProjectLoadingPanel projectName="Night Shift" preparing />);

        expect(screen.getByText('Preparing')).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Night Shift' })).toBeInTheDocument();
    });

    it('says a session is being set up when there is no name yet', () => {
        render(<ProjectLoadingPanel projectName="" preparing />);

        expect(screen.getByRole('heading', { name: 'Setting up your session…' })).toBeInTheDocument();
        expect(screen.queryByText('Preparing')).not.toBeInTheDocument();
    });

    it('keeps the waiting bar and the passing quip from assistive technology', () => {
        const { container } = render(<ProjectLoadingPanel projectName="Night Shift" preparing />);

        expect(screen.getByTestId('segment-bar')).toHaveAttribute('aria-hidden', 'true');
        expect(container.querySelector('p:last-of-type')).toHaveAttribute('aria-hidden', 'true');
    });
});
