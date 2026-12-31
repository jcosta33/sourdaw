import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { expectedLatchKey, latchKeyPaint } from '#/helpers/__tests__/latchKeyPaint';
import { trackStore, type Track as ProjectTrack } from '#/modules/Arrangement/stores';
import { readThemeToken } from '#/styles/testing/themeTokens';

import { stripNameColor, stripNameSize } from '../../../../__tests__/stripNamePaint';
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

    it('renders name, "No tracks" as plain text, mute/solo and a unity fader with its dB readout', () => {
        const vca = makeTrack();
        trackStore.set({ tracks: [vca], selectedTrackId: null, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        const strip = screen.getByRole('row', { name: 'Drums VCA VCA channel' });
        expect(strip).toBeInTheDocument();
        expect(strip).toHaveClass('w-19');
        expect(strip).not.toHaveClass('w-[184px]');
        expect(screen.getByText('Drums VCA')).toBeInTheDocument();
        expect(screen.getByText('No tracks')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /moved by/ })).not.toBeInTheDocument();
        expect(screen.getByTestId('channel-mute-vca-1')).toBeInTheDocument();
        expect(screen.getByTestId('channel-solo-vca-1')).toBeInTheDocument();
        expect(screen.getByTestId('channel-gain-vca-1')).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Drums VCA gain' })).toBeInTheDocument();
        expect(screen.getByText('0.0')).toBeInTheDocument();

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

    it.each([
        { state: 'resting', selected: false, dark: '--color-text-secondary' },
        { state: 'selected', selected: true, dark: '--color-text-primary' },
    ])('draws the name of a $state strip small, in its tone', ({ selected, dark }) => {
        const vca = makeTrack();
        trackStore.set({ tracks: [vca], selectedTrackId: selected ? vca.id : null, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={selected} width="normal" />);
        const name = screen.getByText('Drums VCA');

        expect(stripNameColor('dark', name)).toBe(readThemeToken('dark', dark));
        expect(stripNameColor('light', name)).toBe(readThemeToken('light', '--color-text-primary'));
        expect(stripNameSize(name)).toEqual(['text-[10px]', 'leading-[13px]']);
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

    it('counts its tracks and lists their names on request, without selecting the strip', async () => {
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
        const count = screen.getByRole('button', { name: '2 tracks moved by Drums VCA' });
        expect(count).toHaveTextContent('2 tracks');
        expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
        count.focus();

        fireEvent.click(count);

        const list = screen.getByTestId('vca-assigned-tracks-vca-1');
        expect(screen.getByRole('list')).toBe(list);
        expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Kick', 'Snare']);
        fireEvent.click(list);
        expect(mocks.selectTrack).not.toHaveBeenCalled();
        fireEvent.keyDown(list, { key: 'Escape' });
        expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
        // The popover hands the focus back a task after it closes.
        await waitFor(() => expect(count).toHaveFocus());
    });

    it('opens a long list of names in a focused, scrolling panel', async () => {
        const vca = makeTrack({ id: 'vca-1', name: 'Drums VCA' });
        const members = Array.from({ length: 22 }, (_, index) =>
            makeTrack({ id: `track-${index + 1}`, name: `Track ${index + 1}`, kind: 'audio', vcaGroupId: 'vca-1' })
        );
        trackStore.set({ tracks: [vca, ...members] as ProjectTrack[], selectedTrackId: null, ghostClips: [] });
        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        fireEvent.click(screen.getByRole('button', { name: '22 tracks moved by Drums VCA' }));

        const panel = screen.getByRole('dialog', { name: 'Tracks moved by Drums VCA' });
        expect(panel).toHaveClass('overflow-auto');
        expect(screen.getAllByRole('listitem')).toHaveLength(22);
        // With the focus on the panel, the arrow keys scroll it.
        await waitFor(() => expect(panel).toHaveFocus());
    });

    it('counts a single track in the singular', () => {
        const vca = makeTrack({ id: 'vca-1', name: 'Drums VCA' });
        const kick = makeTrack({ id: 'kick', name: 'Kick', kind: 'audio', vcaGroupId: 'vca-1' });
        trackStore.set({ tracks: [vca, kick] as ProjectTrack[], selectedTrackId: null, ghostClips: [] });

        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        expect(screen.getByRole('button', { name: '1 track moved by Drums VCA' })).toHaveTextContent('1 track');
    });

    const renderVcaMovingKick = () => {
        const vca = makeTrack({ id: 'vca-1', name: 'Drums VCA' });
        const kick = makeTrack({ id: 'kick', name: 'Kick', kind: 'audio', vcaGroupId: 'vca-1' });
        trackStore.set({ tracks: [vca, kick] as ProjectTrack[], selectedTrackId: null, ghostClips: [] });
        renderWithTooltip(<VcaChannelStrip track={vca} isSelected={false} width="normal" />);

        return {
            strip: screen.getByRole('row', { name: 'Drums VCA VCA channel' }),
            count: screen.getByRole('button', { name: '1 track moved by Drums VCA' }),
            removeKick: () => {
                act(() => {
                    trackStore.set({ tracks: [vca] as ProjectTrack[], selectedTrackId: null, ghostClips: [] });
                });
            },
        };
    };

    it('hands the focus to the strip when the last track leaves while the count holds it', () => {
        const { strip, count, removeKick } = renderVcaMovingKick();
        count.focus();

        removeKick();

        expect(screen.getByText('No tracks')).toBeInTheDocument();
        expect(strip).toHaveFocus();
    });

    it('hands the focus to the strip when the last track leaves while the list of names holds it', async () => {
        const { strip, count, removeKick } = renderVcaMovingKick();
        count.focus();
        fireEvent.click(count);
        const panel = screen.getByRole('dialog', { name: 'Tracks moved by Drums VCA' });
        await waitFor(() => expect(panel).toHaveFocus());

        removeKick();

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        await waitFor(() => expect(strip).toHaveFocus());
    });

    it('opens no other menu from a right-click inside the list of names', () => {
        const { count } = renderVcaMovingKick();
        fireEvent.click(count);

        // A default left standing would open the browser's own menu.
        expect(fireEvent.contextMenu(screen.getByRole('listitem'))).toBe(false);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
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
