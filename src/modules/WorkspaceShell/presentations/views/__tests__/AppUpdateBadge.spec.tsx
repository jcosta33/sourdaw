import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { appUpdateStore, defaultAppUpdateState } from '../../../stores/appUpdateStore';
import { AppUpdateBadge } from '../AppUpdateBadge';

const mocks = vi.hoisted(() => ({
    openAppUpdateReleasePage: vi.fn(async () => true),
}));

vi.mock('../../../useCases/appUpdate/openAppUpdateReleasePage', () => ({
    openAppUpdateReleasePage: mocks.openAppUpdateReleasePage,
}));

const sampleNotice: SourdawAppUpdateNotice = {
    currentVersion: '0.1.0',
    latestVersion: '0.2.0',
    releaseUrl: 'https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0',
    summaryLines: ['Improved sample stretching', 'Lowered idle CPU usage'],
    projectFormatNotice: 'Project schema updated to v4.',
};

describe('AppUpdateBadge', () => {
    beforeEach(() => {
        mocks.openAppUpdateReleasePage.mockClear();
        appUpdateStore.set(defaultAppUpdateState);
        transportStore.set({ ...defaultTransportState });
    });

    afterEach(() => {
        appUpdateStore.set(defaultAppUpdateState);
        transportStore.set({ ...defaultTransportState });
    });

    it('renders nothing when no update is available', () => {
        const { container } = render(<AppUpdateBadge />);

        expect(container).toBeEmptyDOMElement();
    });

    it('renders nothing when the available version was dismissed', () => {
        appUpdateStore.set({
            checking: false,
            update: sampleNotice,
            dismissedVersion: '0.2.0',
        });

        const { container } = render(<AppUpdateBadge />);

        expect(container).toBeEmptyDOMElement();
    });

    it.each([
        { label: 'playing', patch: { isPlaying: true, isRecording: false } },
        { label: 'recording', patch: { isPlaying: false, isRecording: true } },
    ])('hides the update badge while transport is $label', ({ patch }) => {
        appUpdateStore.set({ checking: false, update: sampleNotice, dismissedVersion: null });
        transportStore.set({ ...defaultTransportState, ...patch });

        const { container } = render(<AppUpdateBadge />);

        expect(container).toBeEmptyDOMElement();
    });

    it('opens the release notice popover when clicked, opens the official release page, and dismisses cleanly', () => {
        appUpdateStore.set({ checking: false, update: sampleNotice, dismissedVersion: null });
        render(<AppUpdateBadge />);

        const trigger = screen.getByTestId('status-app-update');
        expect(trigger).toHaveAccessibleName('Update v0.2.0 available');
        expect(trigger).toHaveTextContent('Update v0.2.0');

        fireEvent.click(trigger);

        const dialog = screen.getByRole('dialog', { name: 'Update available' });
        expect(dialog).toHaveTextContent('Sourdaw v0.2.0 available');
        expect(dialog).toHaveTextContent('Current: v0.1.0');
        expect(dialog).toHaveTextContent('Improved sample stretching');
        expect(dialog).toHaveTextContent('Lowered idle CPU usage');
        expect(dialog).toHaveTextContent('Project format change: Project schema updated to v4.');

        fireEvent.click(screen.getByRole('button', { name: 'View release' }));
        expect(mocks.openAppUpdateReleasePage).toHaveBeenCalledWith(sampleNotice.releaseUrl);

        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
        });

        expect(appUpdateStore.value?.dismissedVersion).toBe('0.2.0');
        expect(screen.queryByTestId('status-app-update')).not.toBeInTheDocument();
    });

    it('unmounts an open popover during playback and keeps it closed when playback stops', () => {
        appUpdateStore.set({ checking: false, update: sampleNotice, dismissedVersion: null });
        render(<AppUpdateBadge />);

        fireEvent.click(screen.getByTestId('status-app-update'));
        expect(screen.getByRole('dialog', { name: 'Update available' })).toBeInTheDocument();

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: true });
        });
        expect(screen.queryByRole('dialog', { name: 'Update available' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('status-app-update')).not.toBeInTheDocument();

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });
        expect(screen.getByTestId('status-app-update')).toBeInTheDocument();
        expect(screen.queryByRole('dialog', { name: 'Update available' })).not.toBeInTheDocument();
    });
});
