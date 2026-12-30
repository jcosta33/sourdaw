import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { ProjectLoadingOverlay } from '../ProjectLoadingOverlay';

describe('ProjectLoadingOverlay', () => {
    it('should render branding and a loading quip', () => {
        const { container } = render(<ProjectLoadingOverlay />);
        expect(screen.getByText('Sourdaw')).toBeInTheDocument();
        expect(container.textContent).toMatch(/…/);
    });

    it('exposes a polite busy status region that can take focus and hides decorative quips from assistive tech', () => {
        const { container } = render(<ProjectLoadingOverlay />);
        const status = screen.getByRole('status', { name: 'Loading project' });
        expect(status).toHaveAttribute('aria-live', 'polite');
        expect(status).toHaveAttribute('aria-busy', 'true');
        expect(status).toHaveAttribute('tabindex', '-1');
        expect(container.querySelector('p')).toHaveAttribute('aria-hidden', 'true');
    });

    it('carries the strip that moves the window inside the status it announces', () => {
        render(<ProjectLoadingOverlay titleStrip={<div data-testid="title-strip" />} />);

        const status = screen.getByRole('status', { name: 'Loading project' });
        expect(status).toContainElement(screen.getByTestId('title-strip'));
    });

    it('moves focus off a previously focused control onto the overlay on mount', () => {
        const trigger = document.createElement('button');
        trigger.textContent = 'Previous focus';
        document.body.appendChild(trigger);
        try {
            trigger.focus();
            expect(trigger).toHaveFocus();

            render(<ProjectLoadingOverlay />);

            const status = screen.getByRole('status', { name: 'Loading project' });
            expect(status).toHaveFocus();
            expect(trigger).not.toHaveFocus();
        } finally {
            trigger.remove();
        }
    });
});
