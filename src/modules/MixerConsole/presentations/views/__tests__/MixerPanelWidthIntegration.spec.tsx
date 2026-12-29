import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { MixerDockActions } from '../MixerDockActions';
import { MixerPanel } from '../MixerPanel';

afterEach(() => {
    cleanup();
    workspaceStore.set(defaultWorkspaceState);
    trackStore.set(null);
});

const renderMixerWithMenu = (): void => {
    render(
        <>
            <MixerDockActions />
            <MixerPanel />
        </>
    );
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Mixer options' }), { pointerId: 1 });
};

describe('Mixer width control', () => {
    // Covers the width control's identity formerly in mixerChannelWidthKeyboardTestId.
    it('moves the real workspace width from normal to wide', () => {
        workspaceStore.set({ ...defaultWorkspaceState, channelStripWidth: 'normal' });
        const channel = createTrack({ id: 'keys', name: 'Keys', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ tracks: [channel], selectedTrackId: null, ghostClips: [] });
        renderMixerWithMenu();
        const strip = screen.getByRole('row', { name: 'Keys channel', hidden: true });
        expect(strip).toHaveClass('w-19');
        expect(screen.getByTestId('mixer-channel-width')).toContainElement(
            screen.getByRole('menuitemradio', { name: 'Normal', checked: true })
        );

        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Wide' }));

        expect(screen.getByRole('menuitemradio', { name: 'Wide' })).toHaveAttribute('aria-checked', 'true');
        expect(workspaceStore.value?.channelStripWidth).toBe('wide');
        expect(strip).toHaveClass('w-27');
    });
});

describe('Mixer section switches', () => {
    it.each([
        // Every channel shows the section, so the first one answers for it.
        { name: 'Inserts', section: () => screen.queryAllByText('Devices')[0] ?? null },
        { name: 'Sends', section: () => screen.queryByRole('slider', { name: 'Send to Verb', hidden: true }) },
        { name: 'Inputs and Outputs', section: () => screen.queryAllByText('Out')[0] ?? null },
    ])('“$name” shows its section beside the strips and hides it again', ({ name, section }) => {
        const channel = createTrack({ id: 'keys', name: 'Keys', kind: 'audio', withoutDefaultDevice: true });
        const bus = createTrack({ id: 'verb', name: 'Verb', kind: 'bus', withoutDefaultDevice: true });
        trackStore.set({ tracks: [channel, bus], selectedTrackId: null, ghostClips: [] });
        renderMixerWithMenu();
        const entry = screen.getByRole('menuitemcheckbox', { name });
        expect(entry).toHaveAttribute('aria-checked', 'false');
        expect(section()).not.toBeInTheDocument();

        fireEvent.click(entry);
        expect(entry).toHaveAttribute('aria-checked', 'true');
        expect(section()).toBeInTheDocument();

        fireEvent.click(entry);
        expect(entry).toHaveAttribute('aria-checked', 'false');
        expect(section()).not.toBeInTheDocument();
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
