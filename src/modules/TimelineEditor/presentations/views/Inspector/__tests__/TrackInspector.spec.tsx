import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultProjectStoreState, projectStore as actualProjectStore } from '#/modules/Project/stores';
import { setTrackCanonicalRole } from '#/modules/Project/useCases';

import { TrackInspector } from '../TrackInspector';

import { openFoldRows, renderWithOpenRows as render } from './foldRows';

import type { Track } from '../../../../models/TrackViewTypes';

vi.mock('#/modules/Project/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Project/useCases')>()),
    setTrackCanonicalRole: vi.fn(),
}));

// Mock all child components
vi.mock('../TrackHeaderSection', () => ({
    TrackHeaderSection: ({ track }: { track: { name: string } }) => (
        <div data-testid="track-header-section">Header: {track.name}</div>
    ),
}));

vi.mock('../TrackAlternativesSection', () => ({
    TrackAlternativesSection: ({ track }: { track: { name: string } }) => (
        <div data-testid="track-alternatives-section">Alternatives: {track.name}</div>
    ),
}));

vi.mock('../TrackLevelSection', () => ({
    TrackLevelSection: ({ track }: { track: { name: string } }) => (
        <div data-testid="track-level-section">Level: {track.name}</div>
    ),
}));

vi.mock('../TrackDevicesSection', () => ({
    TrackDevicesSection: ({
        track,
        onSelectDevice: _onSelectDevice,
    }: {
        track: { name: string };
        onSelectDevice: (id: string) => void;
    }) => <div data-testid="track-devices-section">Devices: {track.name}</div>,
}));

vi.mock('../TrackAutomationSection', () => ({
    TrackAutomationSection: ({ track }: { track: { name: string } }) => (
        <div data-testid="track-automation-section">Automation: {track.name}</div>
    ),
}));

vi.mock('../SendsEditor', () => ({
    SendsEditor: ({ track }: { track: { name: string } }) => <div data-testid="sends-editor">Sends: {track.name}</div>,
}));

vi.mock('../TrackVcaSection', () => ({
    TrackVcaSection: ({ track }: { track: { name: string } }) => (
        <div data-testid="track-vca-section">VCA: {track.name}</div>
    ),
}));

vi.mock('../TrackMidiFxSection', () => ({
    TrackMidiFxSection: () => <div data-testid="track-midi-fx-section" />,
}));

vi.mock('../TrackFreezeSection', () => ({
    TrackFreezeSection: () => <div data-testid="track-freeze-section" />,
}));

vi.mock('../TrackColorSection', async (original) => ({
    ...(await original<typeof import('../TrackColorSection')>()),
    TrackColorSection: () => <div data-testid="track-color-section" />,
}));

vi.mock('../TrackMidiOutputSection', () => ({
    TrackMidiOutputSection: ({ track, allTracks: _allTracks }: { track: { name: string }; allTracks: unknown[] }) => (
        <div data-testid="track-midi-output-section">MIDI Output: {track.name}</div>
    ),
}));

vi.mock('../TrackRoutingSection', () => ({
    TrackRoutingSection: ({ track }: { track: { name: string } }) => (
        <div data-testid="track-routing-section">Routing: {track.name}</div>
    ),
}));

vi.mock('../TrackLatencySection', () => ({
    TrackLatencySection: ({ trackId }: { trackId: string }) => (
        <div data-testid="track-latency-section">Latency: {trackId}</div>
    ),
}));

vi.mock('../TrackClipsSection', () => ({
    TrackClipsSection: ({
        track,
        onSelectClip: _onSelectClip,
    }: {
        track: { name: string };
        onSelectClip: (id: string) => void;
    }) => <div data-testid="track-clips-section">Clips: {track.name}</div>,
}));

vi.mock('../TakesSection', () => ({
    TakesSection: ({ trackId }: { trackId: string }) => <div data-testid="takes-section">Takes: {trackId}</div>,
}));

vi.mock('../MasterVisualizationsSection', () => ({
    MasterVisualizationsSection: () => <div data-testid="master-visualizations-section">Master Visualizations</div>,
}));

vi.mock('../SignalFlowSection', () => ({
    SignalFlowSection: () => <div data-testid="signal-flow-section">Signal Flow</div>,
}));

vi.mock('../TrackNotesSection', () => ({
    TrackNotesSection: ({ track }: { track: { name: string } }) => (
        <div data-testid="track-notes-section">Notes: {track.name}</div>
    ),
}));

describe('TrackInspector', () => {
    const mockOnSelectClip = vi.fn();
    const mockOnSelectDevice = vi.fn();

    const mockTrack: Track = {
        id: 'track-1',
        name: 'Test Track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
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
        height: 100,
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
    };

    const mockAllTracks: Track[] = [mockTrack];

    beforeEach(() => {
        vi.clearAllMocks();
        actualProjectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId: '405e744b-dead-843a-9395-86fdcd66368c',
            initialized: true,
        });
    });

    it('should render without crashing', () => {
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={mockTrack}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        expect(screen.getByTestId('track-header-section')).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Track role' })).toBeVisible();
    });

    it('should render all sections for audio track', () => {
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={mockTrack}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        expect(screen.getByTestId('track-header-section')).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Track role' })).toBeVisible();
        expect(screen.getByTestId('track-alternatives-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-level-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-devices-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-automation-section')).toBeInTheDocument();
        expect(screen.getByTestId('sends-editor')).toBeInTheDocument();
        expect(screen.getByTestId('track-vca-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-routing-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-latency-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-clips-section')).toBeInTheDocument();
        expect(screen.getByTestId('takes-section')).toBeInTheDocument();
        expect(screen.getByTestId('signal-flow-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-notes-section')).toBeInTheDocument();
    });

    it.each([
        [
            'midi' as const,
            [
                'track-header-section',
                'track-level-section',
                'track-devices-section',
                'sends-editor',
                'track-midi-fx-section',
                'signal-flow-section',
                'track-automation-section',
                'track-routing-section',
                'track-midi-output-section',
                'track-vca-section',
                'track-clips-section',
                'takes-section',
                'track-alternatives-section',
                'track-freeze-section',
                'track-latency-section',
                'Role and Color',
                'track-notes-section',
            ],
        ],
        [
            'bus' as const,
            [
                'track-header-section',
                'track-level-section',
                'track-devices-section',
                'sends-editor',
                'signal-flow-section',
                'track-automation-section',
                'track-routing-section',
                'track-vca-section',
                'track-freeze-section',
                'track-latency-section',
                'track-color-section',
                'track-notes-section',
            ],
        ],
        [
            'vca' as const,
            [
                'track-header-section',
                'track-level-section',
                'track-vca-section',
                'track-automation-section',
                'track-color-section',
                'track-notes-section',
            ],
        ],
    ])('reads a %s track in one order', (kind, order) => {
        const { container } = render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={{ ...mockTrack, kind }}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        const parts = [...container.querySelectorAll('[data-testid], [data-fold-row]')];
        // A fold row is read by its name, the span after the chevron's.
        const names = parts.map((part) => part.getAttribute('data-testid') ?? part.children[1]?.textContent ?? '');
        expect(names.filter((name) => order.includes(name))).toEqual(order);
    });

    it('should not render MIDI output section for audio track', () => {
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={mockTrack}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        expect(screen.queryByTestId('track-midi-output-section')).not.toBeInTheDocument();
    });

    it('should render MIDI output section for midi track', () => {
        const midiTrack = { ...mockTrack, kind: 'midi' as const };
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={midiTrack}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        expect(screen.getByTestId('track-midi-output-section')).toBeInTheDocument();
    });

    it('should render master visualizations for master track', () => {
        const masterTrack = { ...mockTrack, kind: 'master' as const };
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={masterTrack}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        expect(screen.getByTestId('master-visualizations-section')).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Track role' })).toBeVisible();
    });

    it('should not render master visualizations for non-master track', () => {
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={mockTrack}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        expect(screen.queryByTestId('master-visualizations-section')).not.toBeInTheDocument();
    });

    it('renders bus-specific sections and omits clip, take, midi, role, and master sections for a bus track', () => {
        const busTrack = { ...mockTrack, id: 'bus-1', name: 'Drum Bus', kind: 'bus' as const };
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={busTrack}
                allTracks={[busTrack]}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByTestId('track-header-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-level-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-devices-section')).toBeInTheDocument();
        expect(screen.getByTestId('sends-editor')).toBeInTheDocument();
        expect(screen.getByTestId('signal-flow-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-automation-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-routing-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-vca-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-freeze-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-latency-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-color-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-notes-section')).toBeInTheDocument();

        expect(screen.queryByRole('combobox', { name: 'Track role' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-midi-fx-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-midi-output-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-clips-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('takes-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-alternatives-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('master-visualizations-section')).not.toBeInTheDocument();
    });

    it('renders only header, level, automation, vca, color, and notes sections for a vca track', () => {
        const vcaTrack = { ...mockTrack, id: 'vca-1', name: 'Drums VCA', kind: 'vca' as const };
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={vcaTrack}
                allTracks={[vcaTrack]}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByTestId('track-header-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-level-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-automation-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-vca-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-color-section')).toBeInTheDocument();
        expect(screen.getByTestId('track-notes-section')).toBeInTheDocument();

        expect(screen.queryByRole('combobox', { name: 'Track role' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-alternatives-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-devices-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('sends-editor')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-midi-output-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-routing-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-latency-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('track-clips-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('takes-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('master-visualizations-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('signal-flow-section')).not.toBeInTheDocument();
    });

    it('isolates role request state when a replacement project reuses the selected track id', async () => {
        let rejectFirst!: (error: Error) => void;
        let resolveSecond!: () => void;
        vi.mocked(setTrackCanonicalRole)
            .mockImplementationOnce(
                () =>
                    new Promise<void>((_resolve, reject) => {
                        rejectFirst = reject;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        resolveSecond = resolve;
                    })
            );
        render(
            <TrackInspector
                signalFlowExpanded={false}
                onSignalFlowExpandedChange={vi.fn()}
                track={mockTrack}
                allTracks={mockAllTracks}
                onSelectClip={mockOnSelectClip}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        const firstControl = screen.getByRole('combobox', { name: 'Track role' });
        fireEvent.change(firstControl, { target: { value: 'kick' } });
        await waitFor(() => expect(firstControl).toBeDisabled());

        await act(async () =>
            actualProjectStore.set({
                ...structuredClone(defaultProjectStoreState),
                projectId: '405e744b-dead-843a-9395-86fdcd66368d',
                initialized: true,
            })
        );
        openFoldRows();
        const replacementControl = screen.getByRole('combobox', { name: 'Track role' });
        await waitFor(() => expect(replacementControl).toBeEnabled());
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        fireEvent.change(replacementControl, { target: { value: 'snare' } });
        await waitFor(() => expect(replacementControl).toBeDisabled());
        await act(async () => rejectFirst(new Error('The project changed; select the track again.')));
        expect(setTrackCanonicalRole).toHaveBeenCalledTimes(2);
        expect(replacementControl).toBeDisabled();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        await act(async () => resolveSecond());
        await waitFor(() => expect(replacementControl).toBeEnabled());
    });
});
