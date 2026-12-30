import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

import { ProjectLoadingOverlay } from '../ProjectLoadingOverlay';

describe('ProjectLoadingOverlay — rendering', () => {
    it('renders the Sourdaw title', () => {
        render(<ProjectLoadingOverlay />);
        expect(screen.getByText('Sourdaw')).toBeInTheDocument();
    });

    it('renders the logo', () => {
        render(<ProjectLoadingOverlay />);
        expect(screen.getByRole('img', { name: 'Sourdaw logo' })).toBeInTheDocument();
    });
});

describe('ProjectLoadingOverlay — announcement', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('says the name alone, and nothing new however long the load takes', () => {
        vi.useFakeTimers();
        render(<ProjectLoadingOverlay />);
        const status = screen.getByRole('status', { name: 'Loading project' });
        expect(status.textContent).toBe('Sourdaw');

        act(() => {
            vi.advanceTimersByTime(10_000);
        });

        expect(status.textContent).toBe('Sourdaw');
    });
});
