import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ProjectLoadingOverlay } from '../ProjectLoadingOverlay';

const QUIPS = [
    'Preheating the oven…',
    'Feeding the starter…',
    'Kneading the dough…',
    'Letting it rise…',
    'Proofing the mix…',
    'Scoring the loaf…',
    'Warming up the crust…',
    'Folding in the layers…',
    'Checking the gluten structure…',
    'Dusting with flour…',
    'Shaping the boule…',
    'Adjusting oven spring…',
    'Activating the yeast…',
    'Adding a pinch of reverb…',
    'Measuring the hydration…',
    'Building the crumb…',
    'Almost golden brown…',
    'The aroma is incredible…',
];

const readQuip = (): string => document.querySelector('p[aria-hidden="true"]')?.textContent ?? '';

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

describe('ProjectLoadingOverlay — quip text', () => {
    it('displays a quip from the LOADING_QUIPS pool', () => {
        render(<ProjectLoadingOverlay />);
        expect(QUIPS).toContain(readQuip());
    });
});

describe('ProjectLoadingOverlay — quip rotation', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('rotates to a different quip after 2500ms', () => {
        render(<ProjectLoadingOverlay />);
        const firstQuip = readQuip();

        act(() => {
            vi.advanceTimersByTime(2500);
        });

        // The quip should have changed (modulo wrap — but 18 quips means 1 step won't wrap)
        expect(readQuip()).not.toBe(firstQuip);
    });

    it('keeps one quip where motion is reduced', () => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: query === '(prefers-reduced-motion: reduce)',
            media: query,
        }));
        render(<ProjectLoadingOverlay />);
        const firstQuip = readQuip();

        act(() => {
            vi.advanceTimersByTime(10_000);
        });

        expect(QUIPS).toContain(firstQuip);
        expect(readQuip()).toBe(firstQuip);
    });
});
