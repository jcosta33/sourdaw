import { act, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultTimelineEditingState, mixerSnapshotStore, timelineEditingStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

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

// Mock useCases
vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/WorkspaceShell/useCases')>()),
    cycleChannelStripWidth: vi.fn(),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const stores = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    const { createStore } = await import('#/infra/store/createStore');
    return { ...stores, mixerSnapshotStore: createStore<NonNullable<typeof stores.mixerSnapshotStore.value>>() };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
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

vi.mock('../Mixer/MixHealthDialog', () => ({
    MixHealthDialog: ({ open }: { open: boolean }) => <div data-testid="mix-health-dialog" data-open={open} />,
}));

describe('MixerPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mixerSnapshotStore.set({ snapshots: [{ id: 'snap-1', name: 'Snapshot 1', createdAt: 0, channels: [] }] });
    });

    it('should render all channel strips and master', () => {
        render(<MixerPanel />);
        expect(screen.getByTestId('channel-strip-track-1')).toBeInTheDocument();
        expect(screen.getByTestId('channel-strip-track-2')).toBeInTheDocument();
        expect(screen.getByTestId('master-channel-strip')).toBeInTheDocument();
    });

    it('should call cycleChannelStripWidth on width button click', async () => {
        render(<MixerPanel />);
        const widthButton = screen.getByLabelText(/Channel width:/);
        fireEvent.click(widthButton);

        const { cycleChannelStripWidth } = await import('#/modules/WorkspaceShell/useCases');
        expect(cycleChannelStripWidth).toHaveBeenCalled();
    });

    it('should show and hide snapshots panel', async () => {
        render(<MixerPanel />);
        const snapshotsButton = screen.getByLabelText('Recall mixer snapshot');

        fireEvent.click(snapshotsButton);
        expect(screen.getByText('Snapshot 1')).toBeInTheDocument();

        // Click save snapshot
        const saveButton = screen.getByLabelText('Save mixer snapshot');
        fireEvent.click(saveButton);

        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'editMixerSnapshot', payload: { kind: 'save' } },
            expect.objectContaining({ shouldExecute: expect.any(Function), shouldCommit: expect.any(Function) })
        );
    });

    it('announces whether the snapshot list is open', () => {
        render(<MixerPanel />);
        const recall = screen.getByLabelText('Recall mixer snapshot');
        expect(recall).toHaveAttribute('aria-expanded', 'false');

        fireEvent.click(recall);
        expect(recall).toHaveAttribute('aria-expanded', 'true');

        fireEvent.click(recall);
        expect(recall).toHaveAttribute('aria-expanded', 'false');
    });

    // The global shortcut layer gates Delete / Backspace on
    // closest('[role="menu"]') (#3618): without a menu-role ancestor a Delete
    // from inside the open dropdown deletes the arrangement clips behind it.
    it('snapshot options sit inside a [role="menu"] surface', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));

        expect(screen.getByText('Snapshot 1').closest('[role="menu"]')).not.toBeNull();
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
            expect(screen.getByText(/Mixer - 1 channels/i)).toBeInTheDocument();
            expect(screen.getByTestId('master-channel-strip')).toBeInTheDocument();
        });

        it('shows them again while the session shows hidden tracks', () => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });

            render(<MixerPanel />);

            expect(screen.getByTestId('channel-strip-track-2')).toBeInTheDocument();
            expect(screen.getByTestId('channel-strip-in-folder')).toBeInTheDocument();
            expect(screen.getByText(/Mixer - 3 channels/i)).toBeInTheDocument();
        });
    });

    it('should render correct title based on track count', () => {
        render(<MixerPanel />);
        expect(screen.getByText(/Mixer - 2 channels/i)).toBeInTheDocument();
    });

    it('dispatches recall by snapshot ID and closes the menu', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        fireEvent.click(screen.getByText('Snapshot 1'));

        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'applyMixerSnapshot', payload: { kind: 'recall', snapshotId: 'snap-1' } },
            expect.any(Object)
        );
        expect(screen.queryByText('Snapshot 1')).not.toBeInTheDocument();
    });

    it('dispatches deletion and reads subsequent list changes from the projection', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        fireEvent.click(screen.getByLabelText('Delete Snapshot 1'));

        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'editMixerSnapshot', payload: { kind: 'delete', snapshotId: 'snap-1' } },
            expect.any(Object)
        );

        act(() => {
            mixerSnapshotStore.set({ snapshots: [{ id: 'snap-2', name: 'Snapshot 2', createdAt: 0, channels: [] }] });
        });
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        expect(screen.getByText('Snapshot 2')).toBeInTheDocument();
        expect(screen.queryByText('Snapshot 1')).not.toBeInTheDocument();
    });

    it('closes the snapshot key when the last snapshot is deleted', () => {
        render(<MixerPanel />);
        const recall = screen.getByLabelText('Recall mixer snapshot');
        fireEvent.click(recall);
        fireEvent.click(screen.getByLabelText('Delete Snapshot 1'));
        act(() => mixerSnapshotStore.set({ snapshots: [] }));

        expect(recall).toBeDisabled();
        expect(recall).toHaveAttribute('aria-expanded', 'false');
        expect(recall).toHaveAttribute('data-variant', 'ghost');
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('should commit a trimmed rename on blur and exit edit mode', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        fireEvent.click(screen.getByLabelText('Rename Snapshot 1'));

        const input = screen.getByDisplayValue('Snapshot 1');
        fireEvent.blur(input, { target: { value: '  Drum bus  ' } });

        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'editMixerSnapshot', payload: { kind: 'rename', snapshotId: 'snap-1', name: 'Drum bus' } },
            expect.any(Object)
        );
        expect(screen.queryByDisplayValue('Snapshot 1')).not.toBeInTheDocument();
    });

    it('should discard a rename when the trimmed name is blank', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        fireEvent.click(screen.getByLabelText('Rename Snapshot 1'));

        const input = screen.getByDisplayValue('Snapshot 1');
        fireEvent.blur(input, { target: { value: '   ' } });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.getByText('Snapshot 1')).toBeInTheDocument();
    });

    it('should commit rename when Enter is pressed', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        fireEvent.click(screen.getByLabelText('Rename Snapshot 1'));

        const input = screen.getByDisplayValue('Snapshot 1');
        fireEvent.change(input, { target: { value: 'Vocal bus' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'editMixerSnapshot', payload: { kind: 'rename', snapshotId: 'snap-1', name: 'Vocal bus' } },
            expect.any(Object)
        );
    });

    it('should cancel rename without committing when Escape is pressed', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        fireEvent.click(screen.getByLabelText('Rename Snapshot 1'));

        const input = screen.getByDisplayValue('Snapshot 1');
        fireEvent.change(input, { target: { value: 'Vocal bus' } });
        fireEvent.keyDown(input, { key: 'Escape' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        // Escape also bubbles to the document-level dismiss listener, which closes the whole panel.
        expect(screen.queryByText('Snapshot 1')).not.toBeInTheDocument();
    });

    it('should open the mix health dialog when the AI button is clicked', () => {
        render(<MixerPanel />);
        expect(screen.getByTestId('mix-health-dialog')).toHaveAttribute('data-open', 'false');

        fireEvent.click(screen.getByLabelText('AI Mix Health Analysis'));

        expect(screen.getByTestId('mix-health-dialog')).toHaveAttribute('data-open', 'true');
    });

    it('should exclude folder tracks from channel strips and the header count', () => {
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
        expect(screen.getByText(/Mixer - 1 channels/i)).toBeInTheDocument();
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
        expect(screen.getByText(/Mixer - 1 channels/i)).toBeInTheDocument();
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
        expect(screen.getByText(/Mixer - 0 channels/i)).toBeInTheDocument();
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
        expect(screen.getByText(/Mixer - 2 channels/i)).toBeInTheDocument();
    });

    it('dispatches addTrack(vca) when the Add VCA track button is clicked', async () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByTestId('mixer-add-vca'));

        const { executeUserAppAction } = await import('#/modules/Command/useCases');
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'addTrack',
            payload: { kind: 'vca' },
        });
    });

    it('should close the snapshots panel when clicking outside it', () => {
        render(<MixerPanel />);
        fireEvent.click(screen.getByLabelText('Recall mixer snapshot'));
        expect(screen.getByText('Snapshot 1')).toBeInTheDocument();

        fireEvent.mouseDown(document.body);

        expect(screen.queryByText('Snapshot 1')).not.toBeInTheDocument();
    });
});
