import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCrustWallFeed, type CrustShownMeters } from '../../helpers/crustWallFeed';
import { CrustWallScreen } from '../CrustWallScreen';

const SILENT: CrustShownMeters = {
    outputDb: -100,
    lufsMomentary: -100,
    lufsShortTerm: -100,
    lufsIntegrated: -100,
    lra: 0,
    truepeakMax: -100,
    truepeakExceeded: false,
};

const LOUD: CrustShownMeters = {
    outputDb: -6,
    lufsMomentary: -6.8,
    lufsShortTerm: -7.3,
    lufsIntegrated: -9.1,
    lra: 4.2,
    truepeakMax: -0.1,
    truepeakExceeded: true,
};

function renderScreen({
    deltaListen = false,
    targetLufs = -14,
}: { deltaListen?: boolean; targetLufs?: number | null } = {}) {
    const feed = createCrustWallFeed(SILENT);
    const view = render(
        <CrustWallScreen feed={feed} ceilingDb={-0.3} deltaListen={deltaListen} targetLufs={targetLufs} />
    );
    const part = (slot: string): Element | null => view.container.querySelector(`[data-slot="${slot}"]`);
    const figure = (label: string): Element | null => screen.getByText(label).nextElementSibling;
    return { feed, part, figure };
}

/** A media query answering that reduced motion is asked for. */
function preferReducedMotion(): void {
    vi.mocked(window.matchMedia).mockImplementation((query) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }));
}

describe('CrustWallScreen', () => {
    const matchMedia = vi.mocked(window.matchMedia).getMockImplementation();

    afterEach(() => {
        vi.useRealTimers();
        if (matchMedia) {
            vi.mocked(window.matchMedia).mockImplementation(matchMedia);
        }
    });

    it('is a named screen with its figures labelled, and announces none of them', () => {
        renderScreen();

        expect(screen.getByRole('group', { name: /^Output level over the last four seconds/ })).toBeVisible();
        for (const label of ['Momentary', 'Short-term', 'Integrated', 'Loudness range', 'Shaved off', 'True peak']) {
            expect(screen.getByText(label), label).toBeVisible();
        }
        expect(screen.queryByRole('status')).toBeNull();
        expect(screen.getByRole('group', { name: /^Output level/ }).querySelector('[aria-live]')).toBeNull();
    });

    it('draws each reading on the wall and writes its figures', () => {
        const { feed, part, figure } = renderScreen();

        act(() => feed.record(LOUD, { outputDb: -6, reductionDb: 4.2 }, 1010));

        expect(part('wall-cap')).toHaveAttribute('d', 'M511 14v3');
        expect(part('wall-cut')?.getAttribute('d')).toBe('M513 14H587.6v3H513Z');
        expect(figure('Short-term')).toHaveTextContent('−7.3');
        expect(figure('Integrated')).toHaveTextContent('−9.1');
        expect(figure('Momentary')).toHaveTextContent('−6.8');
        expect(figure('Over target')).toHaveTextContent('6.7 dB');
        expect(figure('Loudness range')).toHaveTextContent('4.2 LU');
        expect(figure('Shaved off')).toHaveTextContent('4.2 dB');
        expect(figure('True peak')).toHaveTextContent('−0.1 dBTP');
        expect(screen.getByRole('meter', { name: 'Processed peak' })).toHaveAttribute('aria-valuetext', '−6.0 dBFS');
    });

    it.each([
        // Automation holds the engine's ceiling under the stored -0.3, and the engine flags the peak.
        [-2, true, 'past'],
        // The engine does not flag a peak over the stored ceiling while automation holds its own higher.
        [-0.1, false, 'plain'],
        // Rounding flags a peak on the ceiling.
        [-0.299975, true, 'plain'],
    ])('marks a held true peak of %s dBTP, flagged %s, as %s', (truepeakMax, truepeakExceeded, tone) => {
        const { feed, figure } = renderScreen();

        act(() => feed.record({ ...LOUD, truepeakMax, truepeakExceeded }, { outputDb: -6, reductionDb: 0 }, 1010));

        expect(figure('True peak')?.querySelector('[data-tone]')).toHaveAttribute('data-tone', tone);
    });

    it('shows the no-reading marks while there is nothing metered', () => {
        const { feed, part, figure } = renderScreen();
        act(() => feed.record(LOUD, { outputDb: -6, reductionDb: 4 }, 1010));
        expect(screen.getByText('over the ceiling')).not.toHaveAttribute('hidden');

        act(() => feed.idle(1210));

        expect(screen.getByText('over the ceiling')).toHaveAttribute('hidden');

        for (const label of ['Momentary', 'Short-term', 'Integrated', 'Over target', 'Loudness range', 'Shaved off']) {
            expect(figure(label), label).toHaveTextContent('—');
        }
        expect(figure('True peak')).toHaveTextContent('—');
        expect(part('loudness-under')).toHaveAttribute('d', '');
        // The last reading has moved down the wall, and nothing stands in its place.
        expect(part('wall-cap')).toHaveAttribute('d', 'M511 26v3');
        expect(screen.getByRole('meter', { name: 'Processed peak' })).toHaveAttribute(
            'aria-valuetext',
            'Below meter floor'
        );
    });

    it('stands the ceiling and the target as walls', () => {
        const { part } = renderScreen();

        expect(part('wall-ceiling')).toHaveAttribute('d', 'M614.6 0V266');
        expect(part('loudness-target')).toHaveAttribute('d', 'M368 295V353');
        expect(screen.getByText('−14 LUFS')).toBeVisible();
    });

    it('draws no target wall or figure with no target', () => {
        const { part, figure } = renderScreen({ targetLufs: null });

        expect(part('loudness-target')).toBeNull();
        expect(screen.queryByText(/LUFS$/, { selector: '.text-foreground' })).toBeNull();
        expect(figure('Over target')).toHaveTextContent('—');
    });

    it('hides the output and keeps what was shaved off while Delta is on', () => {
        const { feed, part } = renderScreen({ deltaListen: true });

        act(() => feed.record(LOUD, { outputDb: -6, reductionDb: 4 }, 1010));

        expect(part('wall-body')?.closest('g')).toHaveAttribute('visibility', 'hidden');
        expect(part('wall-cap')?.closest('g')).toHaveAttribute('visibility', 'hidden');
        expect(part('wall-cut')?.closest('g')).toBeNull();
        expect(part('wall-cut')?.getAttribute('d')).not.toBe('');
        expect(screen.getByText('Hearing only what is shaved off')).toBeVisible();
    });

    it('redraws a few times a second rather than at each reading with reduced motion', () => {
        preferReducedMotion();
        vi.useFakeTimers();
        const { feed, part } = renderScreen();

        act(() => feed.record(LOUD, { outputDb: -6, reductionDb: 0 }, 1010));
        expect(part('wall-cap')).toHaveAttribute('d', '');

        act(() => {
            vi.advanceTimersByTime(250);
        });
        expect(part('wall-cap')).toHaveAttribute('d', 'M511 14v3');
    });
});
