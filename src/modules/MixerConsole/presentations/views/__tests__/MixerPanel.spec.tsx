import { render, screen } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultTimelineEditingState, timelineEditingStore } from '#/modules/Arrangement/stores';

import { MixerPanel } from '../MixerPanel';

// Mock hooks
type MockMixerTrack = { id: string; kind: string; name: string };

const trackMocks = vi.hoisted(() => ({
    useTracks: vi.fn<() => { tracks: MockMixerTrack[]; selectedTrackId: string | null }>(() => ({
        tracks: [
            { id: 'track-1', kind: 'audio', name: 'Audio 1' },
            { id: 'track-2', kind: 'midi', name: 'Midi 1' },
        ],
        selectedTrackId: 'track-1',
    })),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: trackMocks.useTracks,
}));

vi.mock('../../hooks/useWorkspaceState', () => ({
    useWorkspaceState: vi.fn(() => ({
        channelStripWidth: 'normal',
    })),
}));

// Mock child components
vi.mock('../Mixer/ExpandedChannelStrip', () => ({
    ExpandedChannelStrip: ({ track }: { track: { id: string; name: string } }) => (
        <div data-testid={`channel-strip-${track.id}`}>{track.name}</div>
    ),
}));

vi.mock('../Mixer/VcaChannelStrip', () => ({
    VcaChannelStrip: ({ track }: { track: { id: string; name: string } }) => (
        <div data-testid={`vca-strip-${track.id}`}>{track.name}</div>
    ),
}));

vi.mock('../Mixer/MasterChannelStrip', () => ({
    MasterChannelStrip: ({ track, isSelected }: { track?: { id: string }; isSelected?: boolean }) => (
        <div data-testid="master-channel-strip" data-track-id={track?.id} data-selected={String(isSelected)}>
            Master
        </div>
    ),
}));

const gridNamed = (count: number): HTMLElement =>
    screen.getByRole('grid', { name: `Mixer channels, ${count} channels` });

describe('MixerPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render all channel strips and master', () => {
        render(<MixerPanel />);
        expect(screen.getByTestId('channel-strip-track-1')).toBeInTheDocument();
        expect(screen.getByTestId('channel-strip-track-2')).toBeInTheDocument();
        expect(screen.getByTestId('master-channel-strip')).toBeInTheDocument();
    });

    describe('hidden tracks', () => {
        const hiddenTracks: (MockMixerTrack & { parentId?: string | null; hidden?: boolean })[] = [
            { id: 'track-1', kind: 'audio', name: 'Audio 1' },
            { id: 'track-2', kind: 'midi', name: 'Midi 1', hidden: true },
            { id: 'folder', kind: 'folder', name: 'Folder', hidden: true },
            { id: 'in-folder', kind: 'audio', name: 'In folder', parentId: 'folder' },
        ];

        beforeEach(() => {
            trackMocks.useTracks.mockReturnValue({ tracks: hiddenTracks, selectedTrackId: null });
        });

        afterEach(() => {
            timelineEditingStore.set(defaultTimelineEditingState);
            trackMocks.useTracks.mockReturnValue({
                tracks: [
                    { id: 'track-1', kind: 'audio', name: 'Audio 1' },
                    { id: 'track-2', kind: 'midi', name: 'Midi 1' },
                ],
                selectedTrackId: 'track-1',
            });
        });

        it('leaves out a hidden track and the children of a hidden folder', () => {
            render(<MixerPanel />);

            expect(screen.getByTestId('channel-strip-track-1')).toBeInTheDocument();
            expect(screen.queryByTestId('channel-strip-track-2')).not.toBeInTheDocument();
            expect(screen.queryByTestId('channel-strip-in-folder')).not.toBeInTheDocument();
            expect(gridNamed(1)).toBeInTheDocument();
            expect(screen.getByTestId('master-channel-strip')).toBeInTheDocument();
        });

        it('shows them again while the session shows hidden tracks', () => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });

            render(<MixerPanel />);

            expect(screen.getByTestId('channel-strip-track-2')).toBeInTheDocument();
            expect(screen.getByTestId('channel-strip-in-folder')).toBeInTheDocument();
            expect(gridNamed(3)).toBeInTheDocument();
        });
    });

    it('should name the channel grid with the track count', () => {
        render(<MixerPanel />);
        expect(gridNamed(2)).toBeInTheDocument();
    });

    it('should exclude folder tracks from channel strips and the channel count', () => {
        trackMocks.useTracks.mockReturnValueOnce({
            tracks: [
                { id: 'track-1', kind: 'audio', name: 'Audio 1' },
                { id: 'folder-1', kind: 'folder', name: 'Folder 1' },
            ],
            selectedTrackId: 'track-1',
        });

        render(<MixerPanel />);

        expect(screen.getByTestId('channel-strip-track-1')).toBeInTheDocument();
        expect(screen.queryByTestId('channel-strip-folder-1')).not.toBeInTheDocument();
        expect(gridNamed(1)).toBeInTheDocument();
    });

    it('should render the master row only as the dedicated master strip', () => {
        trackMocks.useTracks.mockReturnValueOnce({
            tracks: [
                { id: 'master', kind: 'master', name: 'Master' },
                { id: 'track-1', kind: 'midi', name: 'MIDI 1' },
            ],
            selectedTrackId: 'track-1',
        });

        render(<MixerPanel />);

        expect(screen.getAllByTestId(/^channel-strip-/).map((strip) => strip.dataset.testid)).toEqual([
            'channel-strip-track-1',
        ]);
        expect(screen.getAllByTestId('master-channel-strip')).toHaveLength(1);
        expect(gridNamed(1)).toBeInTheDocument();
    });

    it.each([
        ['master', 'true'],
        ['track-1', 'false'],
    ])('hands the master row to the master strip with selection %s -> %s', (selectedTrackId, expected) => {
        trackMocks.useTracks.mockReturnValueOnce({
            tracks: [
                { id: 'master', kind: 'master', name: 'Master' },
                { id: 'track-1', kind: 'midi', name: 'MIDI 1' },
            ],
            selectedTrackId,
        });

        render(<MixerPanel />);

        const strip = screen.getByTestId('master-channel-strip');
        expect(strip).toHaveAttribute('data-track-id', 'master');
        expect(strip).toHaveAttribute('data-selected', expected);
    });

    it('should render the blocked state when only the master row exists', () => {
        trackMocks.useTracks.mockReturnValueOnce({
            tracks: [{ id: 'master', kind: 'master', name: 'Master' }],
            selectedTrackId: null,
        });

        render(<MixerPanel />);

        expect(screen.getByText('No tracks in the oven yet')).toBeInTheDocument();
        expect(screen.getByTestId('master-channel-strip')).toBeInTheDocument();
        expect(screen.queryByTestId('channel-strip-master')).not.toBeInTheDocument();
        expect(gridNamed(0)).toBeInTheDocument();
    });

    it('should render the blocked state when there are no tracks', () => {
        trackMocks.useTracks.mockReturnValueOnce({ tracks: [], selectedTrackId: null });

        render(<MixerPanel />);

        expect(screen.getByText('No tracks in the oven yet')).toBeInTheDocument();
    });

    it('renders VcaChannelStrip for vca tracks and ExpandedChannelStrip for other channel tracks', () => {
        trackMocks.useTracks.mockReturnValueOnce({
            tracks: [
                { id: 'track-1', kind: 'audio', name: 'Audio 1' },
                { id: 'vca-1', kind: 'vca', name: 'Drums VCA' },
            ],
            selectedTrackId: 'vca-1',
        });

        render(<MixerPanel />);

        expect(screen.getByTestId('channel-strip-track-1')).toBeInTheDocument();
        expect(screen.getByTestId('vca-strip-vca-1')).toBeInTheDocument();
        expect(screen.queryByTestId('channel-strip-vca-1')).not.toBeInTheDocument();
        expect(gridNamed(2)).toBeInTheDocument();
    });
});
