import { useSyncExternalStore } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { normalizeTrack } from '../../../models/Track';
import { selectTrack } from '../../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../../hooks/useTracks';
import { MasterFreezeAlert } from '../MasterFreezeAlert';
import { TrackListHeader } from '../TrackListHeader';

vi.unmock('#/components/ui/tooltip');

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({ tracks: [], selectedTrackId: null })),
}));

vi.mock('../../../useCases/toggleTrackState/selectTrack', () => ({
    selectTrack: vi.fn(),
}));

const ALERT_NAME = 'Master track freeze failed';

const master = normalizeTrack({ id: 'master', name: 'Master', kind: 'master' });
const failedMaster = (errorMessage: string | undefined) => ({
    ...master,
    freezeState: { status: 'error' as const, errorMessage },
});

const showTracks = (...tracks: ReturnType<typeof normalizeTrack>[]): void => {
    vi.mocked(useTracks).mockReturnValue({ tracks, selectedTrackId: null });
};

const TOOLTIP_DELAY_MS = 0;

// A new element each time: `rerender` skips the very element it already holds.
const freshAlert = () => (
    <TooltipProvider delayDuration={TOOLTIP_DELAY_MS}>
        <MasterFreezeAlert />
        <button type="button">Outside control</button>
    </TooltipProvider>
);
const alert = freshAlert();

const readAlert = (): HTMLElement => screen.getByRole('button', { name: ALERT_NAME });

/**
 * Changes the tracks, waits for the key to come or go with the master's failure, then lets what is
 * pending and the tooltip's delay pass, so that a reason which opens late is seen.
 */
const changeTracks = async (
    rerender: (element: ReturnType<typeof freshAlert>) => void,
    ...tracks: ReturnType<typeof normalizeTrack>[]
): Promise<void> => {
    showTracks(...tracks);
    const hasFailed = tracks.some((track) => track.freezeState.status === 'error');
    vi.useFakeTimers();
    try {
        rerender(freshAlert());
        await vi.waitFor(() => expect(screen.queryByRole('button', { name: ALERT_NAME }) !== null).toBe(hasFailed));
        await act(() => vi.advanceTimersByTimeAsync(TOOLTIP_DELAY_MS));
    } finally {
        vi.useRealTimers();
    }
};

describe('MasterFreezeAlert', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        showTracks(master);
    });

    it('shows nothing without a master track', () => {
        showTracks();
        render(alert);

        expect(screen.queryByRole('button', { name: ALERT_NAME })).not.toBeInTheDocument();
    });

    it('shows nothing for a master that has not failed or for another track that has', () => {
        const audio = normalizeTrack({ id: 'audio', name: 'Audio', kind: 'audio' });
        showTracks(master, { ...audio, freezeState: { status: 'error', errorMessage: 'Audio failed' } });
        render(alert);

        expect(screen.queryByTestId('master-freeze-error-marker')).not.toBeInTheDocument();
    });

    it('finds the failed master among several tracks', () => {
        showTracks(normalizeTrack({ id: 'audio', name: 'Audio', kind: 'audio' }), failedMaster('Retry failed'));
        render(alert);

        expect(readAlert()).toBeVisible();
    });

    it('shows the stored reason on hover and describes the key with it', async () => {
        const reason = 'Master freeze failed: output was silent';
        showTracks(failedMaster(reason));
        render(alert);

        fireEvent.pointerMove(readAlert(), { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
        expect(readAlert()).toHaveAccessibleDescription(reason);
    });

    it('shows the reason when the key receives keyboard focus', async () => {
        const reason = 'Master freeze failed: render timed out';
        showTracks(failedMaster(reason));
        render(alert);

        act(() => readAlert().focus());

        expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
        expect(readAlert()).toHaveAccessibleDescription(reason);
    });

    it.each([
        ['missing', undefined],
        ['empty', ''],
    ])('uses the fallback reason for a %s master freeze error', async (_case, errorMessage) => {
        showTracks(failedMaster(errorMessage));
        render(alert);

        act(() => readAlert().focus());

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Freeze failed. Try again.');
        expect(readAlert()).toHaveAccessibleDescription('Freeze failed. Try again.');
    });

    it('leaves with its reason when the master recovers, and carries neither into the next failure', async () => {
        showTracks(failedMaster('First failure'));
        const { rerender } = render(alert);
        act(() => readAlert().focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent('First failure');

        await changeTracks(rerender, master);
        expect(screen.queryByRole('button', { name: ALERT_NAME })).not.toBeInTheDocument();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(selectTrack).not.toHaveBeenCalled();

        await changeTracks(rerender, failedMaster('Second failure'));
        expect(screen.getByTestId('master-freeze-error-marker')).toBeVisible();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(readAlert()).not.toHaveAttribute('aria-describedby');

        act(() => readAlert().focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Second failure');
        expect(readAlert()).toHaveAccessibleDescription('Second failure');
    });

    it('does not reopen a hovered reason for the next failure until the pointer hovers again', async () => {
        showTracks(failedMaster('First failure'));
        const { rerender } = render(alert);
        fireEvent.pointerMove(readAlert(), { pointerType: 'mouse' });
        expect(await screen.findByRole('tooltip')).toHaveTextContent('First failure');

        await changeTracks(rerender, master);
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        await changeTracks(rerender, failedMaster('Second failure'));
        expect(screen.getByTestId('master-freeze-error-marker')).toBeVisible();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(readAlert()).not.toHaveAttribute('aria-describedby');

        fireEvent.pointerMove(readAlert(), { pointerType: 'mouse' });
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Second failure');
        expect(readAlert()).toHaveAccessibleDescription('Second failure');
    });

    it('does not reopen a hovered reason when the failed master leaves the tracks and returns', async () => {
        showTracks(failedMaster('First failure'));
        const { rerender } = render(alert);
        fireEvent.pointerMove(readAlert(), { pointerType: 'mouse' });
        expect(await screen.findByRole('tooltip')).toHaveTextContent('First failure');

        await changeTracks(rerender);
        expect(screen.queryByRole('button', { name: ALERT_NAME })).not.toBeInTheDocument();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        await changeTracks(rerender, failedMaster('Second failure'));
        expect(screen.getByTestId('master-freeze-error-marker')).toBeVisible();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(readAlert()).not.toHaveAttribute('aria-describedby');

        fireEvent.pointerMove(readAlert(), { pointerType: 'mouse' });
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Second failure');
        expect(readAlert()).toHaveAccessibleDescription('Second failure');
    });

    describe('when it goes away in the track list’s band', () => {
        const header = () => (
            <TooltipProvider delayDuration={TOOLTIP_DELAY_MS}>
                <TrackListHeader height={43} />
                <button type="button">Outside control</button>
            </TooltipProvider>
        );
        const optionsKey = () => screen.getByRole('button', { name: 'Track options' });

        // The header holds the alert's element, so only a subscription, as the real hook has, renders it again.
        const listeners = new Set<() => void>();
        const subscribe = (listener: () => void): (() => void) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        };
        let held: ReturnType<typeof normalizeTrack>[] = [];
        const holdTracks = (...tracks: ReturnType<typeof normalizeTrack>[]): void => {
            held = tracks;
            act(() => {
                for (const listener of listeners) {
                    listener();
                }
            });
        };

        beforeEach(() => {
            vi.mocked(useTracks).mockImplementation(function useHeldTracks() {
                return { tracks: useSyncExternalStore(subscribe, () => held), selectedTrackId: null };
            });
        });

        it.each([
            { way: 'the master recovers', remaining: [master] },
            { way: 'the master leaves the tracks', remaining: [] },
        ])('passes the focus it held to “Track options” when $way', ({ remaining }) => {
            holdTracks(failedMaster('Retry failed'));
            render(header());
            act(() => readAlert().focus());

            holdTracks(...remaining);

            expect(screen.queryByRole('button', { name: ALERT_NAME })).not.toBeInTheDocument();
            expect(optionsKey()).toHaveFocus();
        });

        it('leaves the focus that has moved on where it is', () => {
            holdTracks(failedMaster('Retry failed'));
            render(header());
            act(() => readAlert().focus());
            const outside = screen.getByRole('button', { name: 'Outside control' });
            act(() => outside.focus());

            holdTracks(master);

            expect(screen.queryByRole('button', { name: ALERT_NAME })).not.toBeInTheDocument();
            expect(outside).toHaveFocus();
        });
    });

    it('selects the master track on click', () => {
        showTracks(failedMaster('Retry failed'));
        render(alert);

        fireEvent.click(readAlert());

        expect(selectTrack).toHaveBeenCalledWith('master');
    });

    it('keeps Enter and Space from the window shortcuts and leaves other keys alone', () => {
        showTracks(failedMaster('Retry failed'));
        render(alert);
        const windowListener = vi.fn();
        window.addEventListener('keydown', windowListener);
        try {
            // jsdom turns no key into a click, so this holds what the browser needs to do it.
            expect(readAlert().tagName).toBe('BUTTON');
            expect(readAlert()).toHaveAttribute('type', 'button');
            expect(readAlert()).toBeEnabled();
            expect(fireEvent.keyDown(readAlert(), { key: 'Enter' })).toBe(true);
            expect(fireEvent.keyDown(readAlert(), { key: ' ' })).toBe(true);
            expect(windowListener).not.toHaveBeenCalled();

            fireEvent.keyDown(readAlert(), { key: 'Escape' });
            expect(windowListener).toHaveBeenCalledTimes(1);
            expect(selectTrack).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('keydown', windowListener);
        }
    });
});
