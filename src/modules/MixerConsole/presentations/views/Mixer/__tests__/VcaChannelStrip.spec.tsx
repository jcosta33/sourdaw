import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { expectedLatchKey, latchKeyPaint } from '#/helpers/__tests__/latchKeyPaint';
import { trackStore, type Track as ProjectTrack } from '#/modules/Arrangement/stores';

import { VcaChannelStrip } from '../VcaChannelStrip';

import type { Track } from '../../../../models/TrackViewTypes';

const mocks = vi.hoisted(() => ({
    soloTrackExclusive: vi.fn(),
    selectTrack: vi.fn(),
    setTrackGain: vi.fn(),
    executeAppAction: vi.fn(),
    executeUserAppAction: vi.fn(),
    confirmUser: vi.fn<() => Promise<boolean>>(),
    releaseTouchAutomation: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    soloTrackExclusive: mocks.soloTrackExclusive,
    selectTrack: mocks.selectTrack,
    setTrackGain: mocks.setTrackGain,
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    releaseTouchAutomation: mocks.releaseTouchAutomation,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: mocks.executeAppAction,
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/utils/Notification/confirmUser', () => ({
    confirmUser: mocks.confirmUser,
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    captureProjectTransitionAuthority: () => ({ isCurrent: () => true }),
}));

const renderWithTooltip = (ui: React.ReactElement) => render(<TooltipProvider>{ui}</TooltipProvider>);

function makeTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'vca-1',
        name: 'Drums VCA',
        kind: 'vca',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#22d3ee',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

describe('VcaChannelStrip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.confirmUser.mockResolvedValue(true);
        mocks.executeAppAction.mockResolvedValue(undefined);
        mocks.executeUserAppAction.mockResolvedValue(undefined);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        vi.restoreAllMocks();
    });

    it('renders color, name, VCA label, mute/solo, unity fader with dB readout, and empty assigned list', () => {
        const vca = makeTrack();
        trackStore.set({ tracks: [vca], selectedTrackId: null, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        const strip = screen.getByRole('row', { name: 'Drums VCA VCA channel' });
        expect(strip).toBeInTheDocument();
        expect(strip).toHaveClass('w-19');
        expect(strip).not.toHaveClass('w-[184px]');
        expect(screen.getByText('Drums VCA')).toBeInTheDocument();
        expect(screen.getByText('VCA')).toBeInTheDocument();
        expect(screen.getByTestId('channel-mute-vca-1')).toBeInTheDocument();
        expect(screen.getByTestId('channel-solo-vca-1')).toBeInTheDocument();
        expect(screen.getByTestId('channel-gain-vca-1')).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Drums VCA gain' })).toBeInTheDocument();
        expect(screen.getByText('0.0')).toBeInTheDocument();

        const assignedList = screen.getByTestId('vca-assigned-tracks-vca-1');
        expect(assignedList).toHaveAttribute('role', 'list');
        expect(screen.getByRole('region', { name: 'Assigned tracks' })).not.toHaveAttribute('tabindex');
        expect(assignedList).toHaveTextContent('None');

        // Forbidden audio/channel controls must not render on a VCA strip.
        expect(screen.queryByRole('meter')).not.toBeInTheDocument();
        expect(screen.queryByTestId('channel-pan-vca-1')).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: /pan/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /arm/i })).not.toBeInTheDocument();
        expect(screen.queryByText(/I\/O/i)).not.toBeInTheDocument();
        // Input monitoring is a menu item on a strip that has it, so its absence is read in the open menu.
        fireEvent.contextMenu(screen.getByTestId('channel-vca-1'));
        expect(screen.getByRole('menuitem', { name: 'Mute' })).toBeInTheDocument();
        expect(screen.queryByRole('menuitemcheckbox', { name: /monitoring/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: /monitoring/i })).not.toBeInTheDocument();
        expect(screen.queryByText(/MIDI FX/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/Sends/i)).not.toBeInTheDocument();
    });

    it('takes the strip and selected-ground rules the stylesheet draws focus and selection with', () => {
        const vca = makeTrack();
        trackStore.set({ tracks: [vca], selectedTrackId: vca.id, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected width="normal" />);

        const strip = screen.getByRole('row', { name: 'Drums VCA VCA channel' });
        expect(strip.matches('.mixer-strip')).toBe(true);
        expect(strip.matches('.mixer-strip-ground[data-selected]')).toBe(true);
    });

    it.each([true, false])('draws mute and solo as latch keys lit by their meaning (on: %s)', (on) => {
        const vca = makeTrack({ muted: on, soloed: on });
        trackStore.set({ tracks: [vca], selectedTrackId: null, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        expect(latchKeyPaint(screen.getByRole('button', { name: on ? 'Unmute' : 'Mute' }))).toEqual(
            expectedLatchKey({ light: 'mute', on })
        );
        expect(latchKeyPaint(screen.getByRole('button', { name: on ? 'Unsolo' : 'Solo' }))).toEqual(
            expectedLatchKey({ light: 'solo', on })
        );
    });

    it('lists assigned member tracks by name', () => {
        const vca = makeTrack({ id: 'vca-1', name: 'Drums VCA' });
        const kick = makeTrack({ id: 'kick', name: 'Kick', kind: 'audio', color: '#ff5555', vcaGroupId: 'vca-1' });
        const snare = makeTrack({ id: 'snare', name: 'Snare', kind: 'audio', color: '#55ff55', vcaGroupId: 'vca-1' });
        const bass = makeTrack({ id: 'bass', name: 'Bass', kind: 'audio', vcaGroupId: null });
        trackStore.set({
            tracks: [vca, kick, snare, bass] as ProjectTrack[],
            selectedTrackId: null,
            ghostClips: [],
        });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        const items = screen.getAllByRole('listitem');
        expect(items.map((item) => item.textContent)).toEqual(['Kick', 'Snare']);
        expect(screen.queryByText('Bass')).not.toBeInTheDocument();
    });

    it('keeps assigned rows unshrunk and makes the assigned list keyboard-scrollable with 22 tracks', () => {
        const vca = makeTrack({ id: 'vca-1', name: 'Drums VCA' });
        const members = Array.from({ length: 22 }, (_, index) =>
            makeTrack({
                id: `track-${index + 1}`,
                name: `Track ${index + 1}`,
                kind: 'audio',
                vcaGroupId: 'vca-1',
            })
        );
        trackStore.set({
            tracks: [vca, ...members] as ProjectTrack[],
            selectedTrackId: null,
            ghostClips: [],
        });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        const scrollRegion = screen.getByRole('region', { name: 'Assigned tracks' });
        expect(scrollRegion).toHaveClass('overflow-y-auto', 'max-h-24', 'overscroll-contain');
        expect(scrollRegion).toHaveAttribute('tabindex', '0');
        expect(screen.getByTestId('vca-assigned-tracks-vca-1')).toHaveAttribute('role', 'list');

        const items = screen.getAllByRole('listitem');
        expect(items).toHaveLength(22);
        for (const item of items) {
            expect(item).toHaveClass('shrink-0');
        }
    });

    it('supports inline rename, mute/solo toggles, and minimal context menu without Arm or VCA assignment', async () => {
        const vca = makeTrack();
        trackStore.set({ tracks: [vca], selectedTrackId: null, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        fireEvent.click(screen.getByTestId('channel-mute-vca-1'));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            { type: 'muteTrack', payload: { trackId: 'vca-1', muted: true, expectedMuted: false } },
            { skipUndo: true }
        );

        fireEvent.click(screen.getByTestId('channel-solo-vca-1'));
        expect(mocks.soloTrackExclusive).toHaveBeenCalledWith('vca-1');

        fireEvent.doubleClick(screen.getByText('Drums VCA'));
        const input = screen.getByDisplayValue('Drums VCA');
        fireEvent.change(input, { target: { value: 'Perc VCA' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'renameTrack',
            payload: { trackId: 'vca-1', name: 'Perc VCA' },
        });

        fireEvent.contextMenu(screen.getByTestId('channel-vca-1'));
        expect(screen.getByRole('menuitem', { name: 'Mute' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Solo' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Rename…' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Remove Channel' })).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: /Arm/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('menuitemcheckbox')).not.toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: /Solo Safe/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: /New VCA/i })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove Channel' }));
        await waitFor(() =>
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'removeTrack',
                payload: { trackId: 'vca-1' },
            })
        );
    });

    it.each([{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }])(
        'opens the strip menu from %o on the focused strip and returns focus on Escape',
        (press) => {
            const vca = makeTrack();
            trackStore.set({ tracks: [vca], selectedTrackId: null, ghostClips: [] });
            renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);
            const strip = screen.getByRole('row', { name: 'Drums VCA VCA channel' });
            strip.focus();

            fireEvent.keyDown(strip, press);

            const mute = screen.getByRole('menuitem', { name: 'Mute' });
            expect(mute).toHaveFocus();
            fireEvent.keyDown(mute, { key: 'Escape' });
            expect(screen.queryByRole('menu', { name: 'Drums VCA channel actions' })).not.toBeInTheDocument();
            expect(strip).toHaveFocus();
        }
    );

    it('resets VCA gain to unity (1.0) from the gain value context menu', async () => {
        const vca = makeTrack({ gain: 0.5 });
        trackStore.set({ tracks: [vca], selectedTrackId: null, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        fireEvent.contextMenu(screen.getByTestId('channel-gain-vca-1'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to Default' }));

        await waitFor(() =>
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
                {
                    type: 'setTrackGain',
                    payload: {
                        trackId: 'vca-1',
                        gain: 1,
                        expectedGain: 0.5,
                        automationRecordingPolicy: 'suppressed',
                    },
                },
                expect.objectContaining({ shouldExecute: expect.any(Function), onCommitted: expect.any(Function) })
            )
        );
    });
});
