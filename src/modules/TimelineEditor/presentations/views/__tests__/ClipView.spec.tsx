import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { clipSelectionStore } from '#/modules/Arrangement/stores';
import { selectClip } from '#/modules/Arrangement/useCases';
import { readPianoRollSelection, projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';
import { setWorkspaceMode } from '#/modules/WorkspaceShell/useCases';

import { type Clip, type Track } from '../../../models/TrackViewTypes';
import { useTracks } from '../../hooks/useTracks';
import { ClipView } from '../ClipView';

vi.mock('#/components/ui/button', () => ({
    Button: ({ children, onClick, variant, size, className, ...props }: any) => (
        <button
            type="button"
            onClick={onClick}
            data-variant={variant}
            data-size={size}
            className={className}
            {...props}
        >
            {children}
        </button>
    ),
}));

vi.mock('#/components/daw/DawBlockedState', () => ({
    DawBlockedState: ({ title, description, action }: any) => (
        <div data-testid="blocked-state">
            <span>{title}</span>
            <span>{description}</span>
            {action}
        </div>
    ),
}));

vi.mock('#/components/daw/DawControlStrip', () => ({
    DawControlStrip: ({ children, className }: any) => <div className={className}>{children}</div>,
}));

vi.mock('#/components/daw/DawEmptyState', () => ({
    DawEmptyState: ({ title }: any) => <div data-testid="empty-state">{title}</div>,
}));

vi.mock('#/components/daw/DawPanelSurface', () => ({
    DawPanelSurface: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({ tracks: [], selectedTrackId: null })),
}));

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    setWorkspaceMode: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    selectClip: vi.fn(),
}));

const meterMocks = vi.hoisted(() => ({
    transport: { value: { timeSignatureNumerator: 4, timeSignatureDenominator: 4 } },
    changes: { value: { changes: [] as { beat: number; numerator: number; denominator: number }[] } },
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: meterMocks.transport,
    timeSignatureMapStore: meterMocks.changes,
}));

vi.mock('#/infra/store/useStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/useStore')>();
    return {
        useStore: (store: Parameters<typeof actual.useStore>[0], fallback?: unknown) => {
            if (store === meterMocks.transport || store === meterMocks.changes) {
                return store.value;
            }
            return actual.useStore(store, fallback);
        },
    };
});

vi.mock('../ClipView/PianoRoll', () => ({
    PianoRoll: ({
        clipId,
        trackId,
        openedClipIds,
        onScrollChange,
        onBeatWidthChange,
        onContentWidthChange,
        onSelectedNoteIdsChange,
    }: any) => (
        <div
            data-testid="piano-roll"
            data-clip-id={clipId}
            data-track-id={trackId}
            data-opened-clip-ids={openedClipIds ? openedClipIds.join(',') : ''}
        >
            <button type="button" onClick={() => onScrollChange(42)}>
                trigger-scroll
            </button>
            <button type="button" onClick={() => onBeatWidthChange(88)}>
                trigger-beat-width
            </button>
            <button type="button" onClick={() => onContentWidthChange(777)}>
                trigger-content-width
            </button>
            <button
                type="button"
                onClick={() =>
                    onSelectedNoteIdsChange(
                        (previous: Set<string>) => new Set([...previous, 'note-b']),
                        [
                            {
                                clipId,
                                projection: projectPianoRollTakeNotes(
                                    { id: clipId, startBeat: 0, endBeat: 4 },
                                    trackId,
                                    null,
                                    [
                                        { id: 'note-a', pitch: 60, startBeat: 0, duration: 1, velocity: 80 },
                                        { id: 'note-b', pitch: 62, startBeat: 0, duration: 1, velocity: 80 },
                                    ]
                                ),
                            },
                        ]
                    )
                }
            >
                add-note
            </button>
            <button
                type="button"
                onClick={() =>
                    onSelectedNoteIdsChange(new Set(['note-a']), [
                        {
                            clipId,
                            projection: projectPianoRollTakeNotes(
                                { id: clipId, startBeat: 0, endBeat: 4 },
                                trackId,
                                null,
                                [{ id: 'note-a', pitch: 60, startBeat: 0, duration: 1, velocity: 80 }]
                            ),
                        },
                    ])
                }
            >
                select-note
            </button>
        </div>
    ),
}));

vi.mock('../ClipView/WaveformEditor', () => ({
    WaveformEditor: ({ clipId, audioBufferId }: any) => (
        <div data-testid="waveform-editor" data-clip-id={clipId} data-audio-buffer-id={audioBufferId ?? ''} />
    ),
}));

vi.mock('../ClipView/KneadEditor', () => ({
    KneadEditor: ({ clipId, trackId }: any) => (
        <div data-testid="knead-editor" data-clip-id={clipId} data-track-id={trackId} />
    ),
}));

vi.mock('../ClipView/AutomationLane', () => ({
    AutomationLane: ({ clipId, trackId, beatWidth, contentWidth, scrollRef }: any) => (
        <div
            data-testid="automation-lane"
            data-clip-id={clipId ?? 'null'}
            data-track-id={trackId}
            data-beat-width={beatWidth}
            data-content-width={contentWidth}
            ref={scrollRef}
        />
    ),
}));

vi.mock('../ClipEditorTray', () => ({
    ClipEditorTray: ({ children, ...props }: any) => <div {...props}>{children}</div>,
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const makeClip = ({
    id,
    name,
    type,
    audioBufferId,
    trackId,
}: {
    id: string;
    name: string;
    type: 'audio' | 'midi';
    audioBufferId?: string;
    trackId?: string;
}): Clip => ({
    id,
    trackId: trackId ?? 'track-1',
    name,
    startBeat: 0,
    endBeat: 4,
    type,
    audioBufferId,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#7c3aed',
    locked: false,
    muted: false,
});

const makeTrack = ({ id, kind, clips }: { id: string; kind: Track['kind']; clips: Clip[] }): Track => ({
    id,
    name: `Track ${id}`,
    kind,
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: '#7c3aed',
    clips,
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
    height: 64,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'main',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
});

describe('ClipView', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clipSelectionStore.set({ selectedClipId: null, selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({ tracks: [], selectedTrackId: null });
    });

    it('publishes note selection and invalidates it on clip change and unmount', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'MIDI', type: 'midi' });
        const other = makeClip({ id: 'different', name: 'Other', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip, other] })],
            selectedTrackId: 'track-1',
        });
        const view = renderWithTooltip(<ClipView />);
        fireEvent.click(screen.getByText('select-note'));
        const selected = readPianoRollSelection();
        expect(selected).toMatchObject({ clipId: 'clip-midi', viewIds: ['note-a'] });
        act(() =>
            clipSelectionStore.set({
                selectedClipId: 'different',
                selectedClipIds: ['different'],
                marqueeSelection: null,
            })
        );
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        expect(readPianoRollSelection().token).not.toBe(selected.token);
        expect(readPianoRollSelection().clipId).toBeNull();
        fireEvent.click(screen.getByText('select-note'));
        const reopened = readPianoRollSelection();
        view.unmount();
        expect(readPianoRollSelection().clipId).toBeNull();
        expect(readPianoRollSelection().token).not.toBe(reopened.token);
    });

    it('drops old note owners on clip switch before a Shift union', () => {
        const clips = [
            makeClip({ id: 'old', name: 'Old', type: 'midi' }),
            makeClip({ id: 'new', name: 'New', type: 'midi' }),
        ];
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips })],
            selectedTrackId: 'track-1',
        });
        clipSelectionStore.set({ selectedClipId: 'old', selectedClipIds: ['old'], marqueeSelection: null });
        const view = renderWithTooltip(<ClipView />);
        fireEvent.click(screen.getByText('select-note'));
        act(() => {
            clipSelectionStore.set({ selectedClipId: 'new', selectedClipIds: ['new'], marqueeSelection: null });
            expect(readPianoRollSelection().clipId).toBeNull();
        });
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        fireEvent.click(screen.getByText('add-note'));
        expect(readPianoRollSelection()).toMatchObject({ clipId: 'new', viewIds: ['note-b'], status: 'resolved' });
    });

    it('preserves a Shift union across unrelated arrangement marquee emissions', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'MIDI', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });
        clipSelectionStore.set({ selectedClipId: 'clip-midi', selectedClipIds: ['clip-midi'], marqueeSelection: null });
        const view = renderWithTooltip(<ClipView />);
        fireEvent.click(screen.getByText('select-note'));
        const selected = readPianoRollSelection();
        act(() =>
            clipSelectionStore.set({
                selectedClipId: 'clip-midi',
                selectedClipIds: ['clip-midi'],
                marqueeSelection: { startBeat: 0, endBeat: 1, trackIds: ['track-1'] },
            })
        );
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        expect(readPianoRollSelection().token).toBe(selected.token);
        fireEvent.click(screen.getByText('add-note'));
        expect(readPianoRollSelection()).toMatchObject({
            clipId: 'clip-midi',
            viewIds: ['note-a', 'note-b'],
            status: 'resolved',
        });
    });

    it('clears on an opened clip cohort change, but not a reorder', () => {
        const clips = [makeClip({ id: 'a', name: 'A', type: 'midi' }), makeClip({ id: 'b', name: 'B', type: 'midi' })];
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips })],
            selectedTrackId: 'track-1',
        });
        clipSelectionStore.set({ selectedClipId: 'a', selectedClipIds: ['a', 'b'], marqueeSelection: null });
        const view = renderWithTooltip(<ClipView />);
        fireEvent.click(screen.getByText('select-note'));
        const token = readPianoRollSelection().token;
        act(() => clipSelectionStore.set({ selectedClipId: 'a', selectedClipIds: ['b', 'a'], marqueeSelection: null }));
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        expect(readPianoRollSelection().token).toBe(token);
        act(() => clipSelectionStore.set({ selectedClipId: 'a', selectedClipIds: ['a'], marqueeSelection: null }));
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        fireEvent.click(screen.getByText('add-note'));
        expect(readPianoRollSelection()).toMatchObject({ clipId: 'a', viewIds: ['note-b'], status: 'resolved' });
    });

    it('should render without crashing', () => {
        renderWithTooltip(<ClipView />);
        expect(screen.getByTestId('blocked-state')).toBeInTheDocument();
    });

    it('should show blocked state when no track is selected', () => {
        renderWithTooltip(<ClipView />);
        expect(screen.getByText('Select a track to edit clips')).toBeInTheDocument();
    });

    it('should call setWorkspaceMode when back button is clicked', () => {
        renderWithTooltip(<ClipView />);
        fireEvent.click(screen.getByText('Back to Arrange'));
        expect(setWorkspaceMode).toHaveBeenCalledWith('arrange');
    });

    it('should render the piano roll for a midi track with a clip', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const pianoRoll = screen.getByTestId('piano-roll');
        expect(pianoRoll).toHaveAttribute('data-clip-id', 'clip-midi');
        expect(pianoRoll).toHaveAttribute('data-track-id', 'track-1');
        expect(screen.queryByTestId('waveform-editor')).not.toBeInTheDocument();
        expect(screen.queryByTestId('knead-editor')).not.toBeInTheDocument();
        expect(screen.getByText('Track track-1')).toBeInTheDocument();
        expect(screen.getByText('— Midi Clip')).toBeInTheDocument();
        // The note-count readout mirrors the MIDI store's notes for the
        // selected clip (live content, not clip bookkeeping).
        const noteCount = screen.getByTestId('selected-clip-note-count');
        expect(noteCount).toHaveTextContent('0 notes');
        expect(noteCount).toHaveAttribute('aria-label', '0 notes in Midi Clip');
    });

    describe('selected clip start readout', () => {
        const showClipAt = (startBeat: number): void => {
            const clip = { ...makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' }), startBeat };
            vi.mocked(useTracks).mockReturnValue({
                tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
                selectedTrackId: 'track-1',
            });
        };

        beforeEach(() => {
            meterMocks.transport.value = { timeSignatureNumerator: 4, timeSignatureDenominator: 4 };
            meterMocks.changes.value = { changes: [] };
        });

        it('reads a clip at beat 0 as bar 1.1.1', () => {
            showClipAt(0);
            renderWithTooltip(<ClipView />);
            const readout = screen.getByTestId('selected-clip-start-beat');
            expect(readout).toHaveTextContent('@ 1.1.1');
            expect(readout).toHaveAttribute('aria-label', 'Selected clip starts at bar 1.1.1');
        });

        it('counts bars through a 3/4 meter rather than assuming 4/4', () => {
            meterMocks.transport.value = { timeSignatureNumerator: 3, timeSignatureDenominator: 4 };
            showClipAt(9);
            renderWithTooltip(<ClipView />);
            const readout = screen.getByTestId('selected-clip-start-beat');
            expect(readout).toHaveTextContent('@ 4.1.1');
            expect(readout).toHaveAttribute('aria-label', 'Selected clip starts at bar 4.1.1');
        });

        it('counts bars through a meter change on the map', () => {
            meterMocks.changes.value = { changes: [{ beat: 8, numerator: 3, denominator: 4 }] };
            showClipAt(14);
            renderWithTooltip(<ClipView />);
            // Two 4/4 bars, then 3/4 bars from beat 8 open on beats 8, 11 and 14.
            expect(screen.getByTestId('selected-clip-start-beat')).toHaveTextContent('@ 5.1.1');
        });
    });

    it('should render the waveform editor by default for an audio track with a clip', () => {
        const clip = makeClip({ id: 'clip-audio', name: 'Audio Clip', type: 'audio', audioBufferId: 'buf-1' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const waveform = screen.getByTestId('waveform-editor');
        expect(waveform).toHaveAttribute('data-clip-id', 'clip-audio');
        expect(waveform).toHaveAttribute('data-audio-buffer-id', 'buf-1');
        expect(screen.queryByTestId('knead-editor')).not.toBeInTheDocument();
        // The note-count readout is a MIDI-clip surface: absent for audio.
        expect(screen.queryByTestId('selected-clip-note-count')).not.toBeInTheDocument();

        const waveformButton = screen.getByText('Waveform');
        const pitchButton = screen.getByText('Knead (Pitch)');
        expect(waveformButton).toHaveAttribute('aria-pressed', 'true');
        expect(pitchButton).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(waveformButton);
        expect(screen.getByTestId('waveform-editor')).toBeInTheDocument();
    });

    it('does not offer MIDI automation for an audio clip even on a MIDI track', () => {
        const clip = makeClip({ id: 'audio', name: 'Audio', type: 'audio', audioBufferId: 'buffer-a' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });
        renderWithTooltip(<ClipView />);
        expect(screen.queryByTestId('toggle-automation-tray-button')).not.toBeInTheDocument();
        expect(screen.queryByTestId('clip-editor-tray')).not.toBeInTheDocument();
        expect(screen.queryByTestId('piano-roll')).not.toBeInTheDocument();
        expect(screen.getByTestId('waveform-editor')).toHaveAttribute('data-clip-id', 'audio');
        expect(screen.getByTestId('waveform-editor')).toHaveAttribute('data-audio-buffer-id', 'buffer-a');
        expect(screen.getByText('Waveform')).toBeInTheDocument();
        expect(screen.getByText('Knead (Pitch)')).toBeInTheDocument();
    });

    it.each([false, true])('preserves MIDI tray preference %s across audio and empty selections', (shown) => {
        const midi = makeClip({ id: 'midi', name: 'MIDI', type: 'midi' });
        const audio = makeClip({ id: 'audio', name: 'Audio', type: 'audio' });
        const tracks = [makeTrack({ id: 'track-1', kind: 'audio', clips: [midi, audio] })];
        vi.mocked(useTracks).mockReturnValue({ tracks, selectedTrackId: 'track-1' });
        act(() => clipSelectionStore.set({ ...clipSelectionStore.value!, selectedClipId: 'midi' }));
        const view = renderWithTooltip(<ClipView />);
        expect(screen.getByTestId('clip-editor-tray')).toBeInTheDocument();
        expect(screen.getByTestId('piano-roll')).toHaveAttribute('data-clip-id', 'midi');
        expect(screen.queryByText('Waveform')).not.toBeInTheDocument();
        if (!shown) {
            fireEvent.click(screen.getByTestId('toggle-automation-tray-button'));
        }
        act(() => clipSelectionStore.set({ ...clipSelectionStore.value!, selectedClipId: 'audio' }));
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        expect(screen.queryByTestId('toggle-automation-tray-button')).not.toBeInTheDocument();
        expect(screen.queryByTestId('clip-editor-tray')).not.toBeInTheDocument();
        fireEvent.click(screen.getByText('Knead (Pitch)'));
        expect(screen.getByTestId('knead-editor')).toHaveAttribute('data-clip-id', 'audio');
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [] })],
            selectedTrackId: 'track-1',
        });
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        expect(screen.queryByTestId('toggle-automation-tray-button')).not.toBeInTheDocument();
        vi.mocked(useTracks).mockReturnValue({ tracks, selectedTrackId: 'track-1' });
        act(() => clipSelectionStore.set({ ...clipSelectionStore.value!, selectedClipId: 'midi' }));
        view.rerender(
            <TooltipProvider>
                <ClipView />
            </TooltipProvider>
        );
        expect(screen.getByTestId('piano-roll')).toHaveAttribute('data-clip-id', 'midi');
        expect(screen.queryByTestId('knead-editor')).not.toBeInTheDocument();
        expect(screen.queryByText('Waveform')).not.toBeInTheDocument();
        expect(screen.getByTestId('toggle-automation-tray-button')).toHaveAttribute('aria-pressed', String(shown));
        expect(screen.queryByTestId('clip-editor-tray') !== null).toBe(shown);
    });

    it('should switch to the knead editor when the pitch mode button is clicked', () => {
        const clip = makeClip({ id: 'clip-audio', name: 'Audio Clip', type: 'audio', audioBufferId: 'buf-1' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);
        fireEvent.click(screen.getByText('Knead (Pitch)'));

        expect(screen.queryByTestId('waveform-editor')).not.toBeInTheDocument();
        const kneadEditor = screen.getByTestId('knead-editor');
        expect(kneadEditor).toHaveAttribute('data-clip-id', 'clip-audio');
        expect(kneadEditor).toHaveAttribute('data-track-id', 'track-1');
        expect(screen.getByText('Knead (Pitch)')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByText('Waveform')).toHaveAttribute('aria-pressed', 'false');
    });

    it('announces which editor mode, clip and automation tray are on', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'audio' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'audio' });
        clipSelectionStore.set({ selectedClipId: 'clip-b', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByRole('button', { name: 'Waveform' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Knead (Pitch)' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Clip B' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Clip A' })).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(screen.getByRole('button', { name: 'Knead (Pitch)' }));

        expect(screen.getByRole('button', { name: 'Waveform' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Knead (Pitch)' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('should render the empty state for a track with no clips', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByTestId('empty-state')).toHaveTextContent('No clips on this track');
        expect(screen.queryByText('Waveform')).not.toBeInTheDocument();
        expect(screen.queryByTestId('toggle-automation-tray-button')).not.toBeInTheDocument();
        expect(screen.queryByTestId('clip-editor-tray')).not.toBeInTheDocument();
    });

    it('should render a clip switcher when a track has multiple clips and select on click', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'audio' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'audio' });
        clipSelectionStore.set({ selectedClipId: 'clip-b', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const buttonA = screen.getByRole('button', { name: 'Clip A' });
        const buttonB = screen.getByRole('button', { name: 'Clip B' });
        expect(buttonB).toHaveAttribute('aria-pressed', 'true');
        expect(buttonA).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(buttonA);
        expect(selectClip).toHaveBeenCalledWith('clip-a');
    });

    it("declares the MIDI strip's container-query classes for its readouts, clip name and clip keys", () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'midi' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'midi' });
        clipSelectionStore.set({ selectedClipId: 'clip-b', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const strip = screen.getByTestId('selected-track-clip-count').parentElement;
        expect(strip).toHaveClass('@container/clip-strip');
        expect(strip).not.toHaveClass('overflow-x-auto');

        for (const testId of ['selected-clip-start-beat', 'selected-track-clip-count', 'selected-clip-note-count']) {
            expect(screen.getByTestId(testId)).toHaveClass('@max-[480px]/clip-strip:hidden');
        }

        const switcher = screen.getByRole('button', { name: 'Clip B' }).closest('.w-36');
        expect(switcher).toHaveClass('@max-[360px]/clip-strip:w-12');

        expect(screen.getByText('— Clip B').parentElement).toHaveClass('@max-[230px]/clip-strip:hidden');
        expect(screen.getByTestId('toggle-automation-tray-button')).not.toHaveClass('sticky');
    });

    it('gives each name the strip can cut short its full text as a tooltip', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Verse left hand', type: 'audio' });
        const clipB = makeClip({ id: 'clip-b', name: 'Chorus right hand', type: 'audio' });
        clipSelectionStore.set({ selectedClipId: 'clip-b', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByTitle('Track track-1')).toHaveTextContent('Track track-1');
        expect(screen.getAllByTitle('Chorus right hand').map((element) => element.textContent)).toEqual([
            '— Chorus right hand',
            'Chorus right hand',
        ]);
        expect(screen.getByTitle('Verse left hand')).toHaveTextContent('Verse left hand');
    });

    it('lets a header name shrink to a floor and no further, and draws the clip keys small', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'audio' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'audio' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        // The floor is the wrapper's width, which a wrapper that clipped its own overflow would not keep.
        const name = screen.getByTitle('Track track-1');
        expect(name).toHaveClass('truncate');
        expect(name.parentElement).toHaveClass('w-8', 'shrink', 'basis-[max-content]', 'max-w-48');
        expect(name.parentElement).not.toHaveClass('truncate');
        // The clip keys give way long before the names do.
        const switcher = screen.getByRole('button', { name: 'Clip A' }).closest('.w-36');
        expect(switcher).toHaveClass('shrink-[9999]', 'basis-[max-content]');
        expect(screen.getByRole('button', { name: 'Clip A' })).toHaveAttribute('data-size', 'xs');
        // A label this wide and the key's padding stay inside the switcher at its floor.
        const label = screen.getByRole('button', { name: 'Clip A' }).querySelector('[title="Clip A"]');
        expect(label).toHaveClass('max-w-30', 'truncate');
    });

    it('lays every clip key out in one line inside a sideways scroller that holds nothing else', () => {
        const clips = Array.from({ length: 8 }, (_, index) =>
            makeClip({ id: `clip-${index}`, name: `Take ${index}`, type: 'audio' })
        );
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const firstKey = screen.getByRole('button', { name: 'Take 0' });
        const scroller = firstKey.closest('.overflow-x-auto');
        expect(scroller).toHaveClass('min-w-0');
        // The max-content box is what stops the key slot wrapping; jsdom lays nothing out.
        const line = firstKey.closest('.w-max');
        expect(scroller).toContainElement(line as HTMLElement);
        for (const clip of clips) {
            expect(line).toContainElement(screen.getByRole('button', { name: clip.name }));
        }
        expect(scroller).not.toContainElement(screen.getByRole('button', { name: 'Waveform' }));
        expect(scroller).not.toContainElement(screen.getByRole('button', { name: 'Knead (Pitch)' }));
    });

    it('scrolls a keyboard-focused clip key fully into view', () => {
        const scrollIntoView = vi.fn();
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'audio' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'audio' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const key = screen.getByRole('button', { name: 'Clip B' });
        key.scrollIntoView = scrollIntoView;
        act(() => key.focus());

        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    });

    it('should fall back to the first clip when no selection matches', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'audio' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'audio' });
        clipSelectionStore.set({
            selectedClipId: 'not-on-this-track',
            selectedClipIds: [],
            marqueeSelection: null,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByRole('button', { name: 'Clip A' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Clip B' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('opens only selected MIDI clips in selection order regardless of track kind', () => {
        const midiA = makeClip({ id: 'midi-a', name: 'MIDI A', type: 'midi', trackId: 'track-1' });
        const audio = makeClip({ id: 'audio', name: 'Audio', type: 'audio', trackId: 'track-2' });
        const midiB = makeClip({ id: 'midi-b', name: 'MIDI B', type: 'midi', trackId: 'track-2' });
        clipSelectionStore.set({
            selectedClipId: 'midi-a',
            selectedClipIds: ['midi-b', 'audio', 'midi-a'],
            marqueeSelection: null,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [
                makeTrack({ id: 'track-1', kind: 'audio', clips: [midiA] }),
                makeTrack({ id: 'track-2', kind: 'midi', clips: [audio, midiB] }),
            ],
            selectedTrackId: 'track-1',
        });
        renderWithTooltip(<ClipView />);
        expect(screen.getByTestId('piano-roll')).toHaveAttribute('data-opened-clip-ids', 'midi-b,midi-a');
        expect(screen.queryByText('Waveform')).not.toBeInTheDocument();
    });

    it('should not pass openedClipIds when at most one clip is selected', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        clipSelectionStore.set({
            selectedClipId: 'clip-midi',
            selectedClipIds: ['clip-midi'],
            marqueeSelection: null,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByTestId('piano-roll')).toHaveAttribute('data-opened-clip-ids', '');
    });

    it('should pass openedClipIds when multiple midi clips are selected across tracks', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'midi', trackId: 'track-1' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'midi', trackId: 'track-2' });
        clipSelectionStore.set({
            selectedClipId: 'clip-a',
            selectedClipIds: ['clip-a', 'clip-b'],
            marqueeSelection: null,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [
                makeTrack({ id: 'track-1', kind: 'midi', clips: [clipA] }),
                makeTrack({ id: 'track-2', kind: 'midi', clips: [clipB] }),
            ],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByTestId('piano-roll')).toHaveAttribute('data-opened-clip-ids', 'clip-a,clip-b');
    });

    it('should not pass openedClipIds when only one selected id resolves to a midi clip', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'midi', trackId: 'track-1' });
        const clipC = makeClip({ id: 'clip-c', name: 'Clip C', type: 'audio', trackId: 'track-2' });
        clipSelectionStore.set({
            selectedClipId: 'clip-a',
            selectedClipIds: ['clip-a', 'clip-c'],
            marqueeSelection: null,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [
                makeTrack({ id: 'track-1', kind: 'midi', clips: [clipA] }),
                makeTrack({ id: 'track-2', kind: 'audio', clips: [clipC] }),
            ],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByTestId('piano-roll')).toHaveAttribute('data-opened-clip-ids', '');
    });

    it('should sync automation lane scroll and beat/content width from piano roll callbacks', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const automationLane = screen.getByTestId<HTMLDivElement>('automation-lane');
        expect(automationLane.scrollLeft).toBe(0);

        fireEvent.click(screen.getByText('trigger-scroll'));
        expect(automationLane.scrollLeft).toBe(42);

        fireEvent.click(screen.getByText('trigger-beat-width'));
        fireEvent.click(screen.getByText('trigger-content-width'));

        expect(screen.getByTestId('automation-lane')).toHaveAttribute('data-beat-width', '88');
        expect(screen.getByTestId('automation-lane')).toHaveAttribute('data-content-width', '777');
    });

    it('should render the automation toggle button and toggle ClipEditorTray on and off', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const toggleButton = screen.getByTestId('toggle-automation-tray-button');
        expect(toggleButton).toBeInTheDocument();
        expect(toggleButton).toHaveAttribute('aria-pressed', 'true');
        const strip = screen.getByTestId('selected-track-clip-count').parentElement;
        expect(strip).toHaveClass('@container/clip-strip');
        expect(strip).not.toHaveClass('overflow-x-auto');
        expect(toggleButton).not.toHaveClass('sticky');
        expect(toggleButton).toHaveClass('ml-auto');
        expect(screen.getByTestId('clip-editor-tray')).toBeInTheDocument();

        fireEvent.click(toggleButton);

        expect(toggleButton).toHaveAttribute('aria-pressed', 'false');
        expect(screen.queryByTestId('clip-editor-tray')).not.toBeInTheDocument();

        fireEvent.click(toggleButton);

        expect(toggleButton).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('clip-editor-tray')).toBeInTheDocument();
    });

    it('should enforce min-h-[102px] floor on clip-editor-body-row', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const bodyRow = screen.getByTestId('clip-editor-body-row');
        expect(bodyRow).toBeInTheDocument();
        expect(bodyRow.className).toContain('min-h-[102px]');
    });
});
