import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { MixerPanel } from '../MixerPanel';

afterEach(() => {
    cleanup();
    workspaceStore.set(defaultWorkspaceState);
    trackStore.set(null);
});

describe('Mixer width control', () => {
    // Covers the width button identity and cycle formerly in mixerChannelWidthKeyboardTestId.
    it('cycles the real workspace width from normal to wide', () => {
        workspaceStore.set({ ...defaultWorkspaceState, channelStripWidth: 'normal' });
        render(<MixerPanel />);
        const button = screen.getByTestId('mixer-channel-width');
        expect(button).toHaveAccessibleName('Channel width: normal');
        fireEvent.click(button);
        expect(button).toHaveAccessibleName('Channel width: wide');
        expect(workspaceStore.value?.channelStripWidth).toBe('wide');
    });
});

describe('Mixer strip keyboard navigation', () => {
    it('moves focus between the last channel and Master with the arrow keys', () => {
        const channel = createTrack({ id: 'keys', name: 'Keys', kind: 'audio', withoutDefaultDevice: true });
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master' });
        trackStore.set({ tracks: [channel, master], selectedTrackId: null, ghostClips: [] });
        render(<MixerPanel />);
        const channelStrip = screen.getByRole('row', { name: 'Keys channel' });
        const masterStrip = screen.getByRole('row', { name: 'Master channel' });

        channelStrip.focus();
        fireEvent.keyDown(channelStrip, { key: 'ArrowRight' });
        expect(masterStrip).toHaveFocus();

        fireEvent.keyDown(masterStrip, { key: 'ArrowLeft' });
        expect(channelStrip).toHaveFocus();
    });
});
