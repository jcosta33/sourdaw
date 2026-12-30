import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { expectedLatchKey, latchKeyPaint } from '#/helpers/__tests__/latchKeyPaint';

import { MasterChannelStrip } from '../MasterChannelStrip';

import type { Track } from '../../../../models/TrackViewTypes';

const mocks = vi.hoisted(() => ({
    selectTrack: vi.fn<(trackId: string) => void>(),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    selectTrack: mocks.selectTrack,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('../MixerLevelReadout', () => ({
    MixerLevelReadout: ({ control }: { control: React.ReactNode }) => <div>{control}</div>,
}));

vi.mock('../MasterGainControl', () => ({
    MasterGainControl: () => <div data-testid="master-gain-control" />,
}));

function createMasterTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'master',
        name: 'Master',
        kind: 'master',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#888888',
        clips: [],
        devices: [],
        midiFx: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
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
        ...overrides,
    };
}

const renderStrip = (props: { track?: Track; isSelected?: boolean }) =>
    render(
        <TooltipProvider>
            <MasterChannelStrip {...props} />
        </TooltipProvider>
    );

describe('MasterChannelStrip track controls', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('shows the lit mute key only while the master is muted', () => {
        const { unmount } = renderStrip({ track: createMasterTrack({ muted: true }) });
        expect(latchKeyPaint(screen.getByRole('button', { name: 'Unmute' }))).toEqual(
            expectedLatchKey({ light: 'mute', on: true })
        );
        unmount();

        renderStrip({ track: createMasterTrack() });

        expect(screen.queryByRole('button', { name: /mute/i })).not.toBeInTheDocument();
    });

    it('marks the strip as selected only while the master is the selected track', () => {
        const { unmount } = renderStrip({ track: createMasterTrack(), isSelected: true });
        expect(screen.getByRole('row', { name: 'Master channel' })).toHaveAttribute('data-selected');
        unmount();

        renderStrip({ track: createMasterTrack(), isSelected: false });
        expect(screen.getByRole('row', { name: 'Master channel' })).not.toHaveAttribute('data-selected');
    });

    it('selects the master when the strip is clicked', () => {
        renderStrip({ track: createMasterTrack() });

        fireEvent.click(screen.getByRole('row', { name: 'Master channel' }));

        expect(mocks.selectTrack).toHaveBeenCalledExactlyOnceWith('master');
    });

    it('selects the master on Enter from the focused strip', () => {
        renderStrip({ track: createMasterTrack() });
        const strip = screen.getByRole('row', { name: 'Master channel' });
        strip.focus();

        fireEvent.keyDown(strip, { key: 'Enter' });

        expect(mocks.selectTrack).toHaveBeenCalledExactlyOnceWith('master');
    });

    it('mutes the master from its right-click menu without selecting it', () => {
        renderStrip({ track: createMasterTrack() });

        fireEvent.contextMenu(screen.getByRole('row', { name: 'Master channel' }));
        const item = screen.getByRole('menuitemcheckbox', { name: 'Mute' });
        expect(item).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(item);

        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'muteTrack', payload: { trackId: 'master', muted: true, expectedMuted: false } },
            { skipUndo: true }
        );
        expect(screen.queryByRole('menu', { name: 'Master channel actions' })).not.toBeInTheDocument();
        expect(mocks.selectTrack).not.toHaveBeenCalled();
    });

    it.each([{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }])(
        'opens the mute menu from %o on the focused strip and returns focus on Escape',
        (press) => {
            renderStrip({ track: createMasterTrack({ muted: true }) });
            const strip = screen.getByRole('row', { name: 'Master channel' });
            strip.focus();

            fireEvent.keyDown(strip, press);

            const item = screen.getByRole('menuitemcheckbox', { name: /Mute/ });
            expect(item).toHaveFocus();
            expect(item).toHaveAttribute('aria-checked', 'true');
            fireEvent.keyDown(item, { key: 'Escape' });
            expect(screen.queryByRole('menu', { name: 'Master channel actions' })).not.toBeInTheDocument();
            expect(strip).toHaveFocus();
        }
    );

    it('unmutes from the key and leaves the focus on the strip', () => {
        renderStrip({ track: createMasterTrack({ muted: true }) });
        const key = screen.getByTestId('channel-mute-master');
        key.focus();

        fireEvent.click(key);

        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'muteTrack', payload: { trackId: 'master', muted: false, expectedMuted: true } },
            { skipUndo: true }
        );
        expect(screen.getByRole('row', { name: 'Master channel' })).toHaveFocus();
        expect(mocks.selectTrack).not.toHaveBeenCalled();
    });

    it('has no solo control', () => {
        renderStrip({ track: createMasterTrack() });

        expect(screen.queryByRole('button', { name: /solo/i })).not.toBeInTheDocument();
    });

    it('renders the gain strip without selection or mute when the project has no master row', () => {
        renderStrip({});

        expect(screen.getByTestId('master-gain-control')).toBeInTheDocument();
        expect(screen.queryByTestId('channel-mute-master')).not.toBeInTheDocument();
        fireEvent.contextMenu(screen.getByRole('row', { name: 'Master channel' }));
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('row', { name: 'Master channel' }));
        expect(mocks.selectTrack).not.toHaveBeenCalled();
    });
});
