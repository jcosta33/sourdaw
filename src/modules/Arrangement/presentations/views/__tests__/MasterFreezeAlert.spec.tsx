import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { normalizeTrack } from '../../../models/Track';
import { selectTrack } from '../../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../../hooks/useTracks';
import { MasterFreezeAlert } from '../MasterFreezeAlert';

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

const alert = (
    <TooltipProvider delayDuration={0}>
        <MasterFreezeAlert />
        <button type="button">Outside control</button>
    </TooltipProvider>
);

const readAlert = (): HTMLElement => screen.getByRole('button', { name: ALERT_NAME });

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
    });

    it('leaves with its reason when the master recovers, and carries neither into the next failure', async () => {
        showTracks(failedMaster('First failure'));
        const { rerender } = render(alert);
        act(() => readAlert().focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent('First failure');

        showTracks(master);
        rerender(
            <TooltipProvider delayDuration={0}>
                <MasterFreezeAlert />
                <button type="button">Outside control</button>
            </TooltipProvider>
        );
        expect(screen.queryByRole('button', { name: ALERT_NAME })).not.toBeInTheDocument();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(selectTrack).not.toHaveBeenCalled();

        showTracks(failedMaster('Second failure'));
        rerender(
            <TooltipProvider delayDuration={0}>
                <MasterFreezeAlert />
                <button type="button">Outside control</button>
            </TooltipProvider>
        );
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(readAlert()).not.toHaveAttribute('aria-describedby');

        act(() => readAlert().focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Second failure');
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
            fireEvent.keyDown(readAlert(), { key: 'Enter' });
            fireEvent.keyDown(readAlert(), { key: ' ' });
            expect(windowListener).not.toHaveBeenCalled();

            fireEvent.keyDown(readAlert(), { key: 'Escape' });
            expect(windowListener).toHaveBeenCalledTimes(1);
            expect(selectTrack).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('keydown', windowListener);
        }
    });
});
