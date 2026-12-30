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

describe('Mixer section switches', () => {
    it.each([
        // Every channel shows the section, so the first one answers for it.
        { name: 'Show inserts', section: () => screen.queryAllByText('Devices')[0] ?? null },
        { name: 'Show sends', section: () => screen.queryByRole('slider', { name: 'Send to Verb' }) },
        { name: 'Show inputs and outputs', section: () => screen.queryAllByText('Out')[0] ?? null },
    ])('“$name” shows its section beside the strips and hides it again', ({ name, section }) => {
        const channel = createTrack({ id: 'keys', name: 'Keys', kind: 'audio', withoutDefaultDevice: true });
        const bus = createTrack({ id: 'verb', name: 'Verb', kind: 'bus', withoutDefaultDevice: true });
        trackStore.set({ tracks: [channel, bus], selectedTrackId: null, ghostClips: [] });
        render(<MixerPanel />);
        const key = screen.getByRole('button', { name });
        expect(key).toHaveAttribute('aria-pressed', 'false');
        expect(section()).not.toBeInTheDocument();

        fireEvent.click(key);
        expect(key).toHaveAttribute('aria-pressed', 'true');
        expect(section()).toBeInTheDocument();

        fireEvent.click(key);
        expect(key).toHaveAttribute('aria-pressed', 'false');
        expect(section()).not.toBeInTheDocument();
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
