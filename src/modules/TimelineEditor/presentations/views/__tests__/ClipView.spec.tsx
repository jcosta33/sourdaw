import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { clipSelectionStore } from '#/modules/Arrangement/stores';
import { selectClip } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { midiStore } from '#/modules/MIDI/stores';
import { readPianoRollSelection, projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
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

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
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
        editor,
    }: any) => (
        <div
            data-testid="piano-roll"
            data-clip-id={clipId}
            data-track-id={trackId}
            data-opened-clip-ids={openedClipIds ? openedClipIds.join(',') : ''}
        >
            {/* The roll draws the tool row: the slot it is handed, and the first lane's switch from Options. */}
            <div role="toolbar" aria-label="Clip editor tools">
                {editor.clipSlot}
                <button
                    type="button"
                    data-testid="toggle-automation-tray-button"
                    aria-pressed={editor.firstLane.shown}
                    onClick={editor.firstLane.onToggle}
                >
                    First lane
                </button>
            </div>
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

const ClipViewWithShortcuts = (): React.ReactElement => {
    useGlobalKeyboardShortcuts();
    return <ClipView />;
};

/** The slot's name starts with the chosen clip's name. */
const openClipMenu = (chosenName: string): HTMLElement => {
    const slot = screen.getByRole('button', { name: new RegExp(`^${chosenName} `) });
    act(() => slot.focus());
    fireEvent.keyDown(slot, { key: 'Enter' });
    return slot;
};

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
        expect(screen.getByRole('button', { name: /^Midi Clip .*1 clip on Track track-1/ })).toBeInTheDocument();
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

        fireEvent.click(screen.getByRole('button', { name: 'Knead (Pitch)' }));

        expect(screen.getByRole('button', { name: 'Waveform' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Knead (Pitch)' })).toHaveAttribute('aria-pressed', 'true');

        openClipMenu('Clip B');

        expect(screen.getByRole('menuitemradio', { name: /^Clip B / })).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('menuitemradio', { name: /^Clip A / })).toHaveAttribute('aria-checked', 'false');
    });

    it('should render the empty state for a track with no clips', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        expect(screen.getByTestId('empty-state')).toHaveTextContent('No clips on this track');
        // No slot, but the count is still said.
        expect(screen.queryByRole('button', { name: /clips on Track track-1/ })).not.toBeInTheDocument();
        expect(screen.getByTestId('selected-track-clip-count')).toHaveTextContent('0 clips');
        expect(screen.queryByText('Waveform')).not.toBeInTheDocument();
        expect(screen.queryByTestId('toggle-automation-tray-button')).not.toBeInTheDocument();
        expect(screen.queryByTestId('clip-editor-tray')).not.toBeInTheDocument();
    });

    it('selects the clip chosen from the slot of a track with several clips', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'Clip A', type: 'audio' });
        const clipB = makeClip({ id: 'clip-b', name: 'Clip B', type: 'audio' });
        clipSelectionStore.set({ selectedClipId: 'clip-b', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'audio', clips: [clipA, clipB] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);
        openClipMenu('Clip B');
        fireEvent.click(screen.getByRole('menuitemradio', { name: /^Clip A / }));

        expect(vi.mocked(selectClip).mock.calls).toEqual([['clip-a']]);
    });

    it('leaves the tool row of a MIDI clip to the piano roll and hands it the slot', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const rows = screen.getAllByRole('toolbar', { name: 'Clip editor tools' });
        expect(rows).toHaveLength(1);
        expect(screen.getByTestId('piano-roll')).toContainElement(rows[0]!);
        expect(rows[0]).toContainElement(screen.getByRole('button', { name: /^Midi Clip / }));
    });

    // Another MIDI clip keeps the same button; only another editor draws a new one.
    it.each([
        {
            type: 'midi' as const,
            expectSlotNode: (after: HTMLElement, before: HTMLElement) => expect(after).toBe(before),
        },
        {
            type: 'audio' as const,
            expectSlotNode: (after: HTMLElement, before: HTMLElement) => expect(after).not.toBe(before),
        },
    ])('keeps the focus on the slot after choosing a $type clip', async ({ type, expectSlotNode }) => {
        const verse = makeClip({ id: 'verse', name: 'Verse', type: 'midi' });
        const chorus = makeClip({ id: 'chorus', name: 'Chorus', type });
        clipSelectionStore.set({ selectedClipId: 'verse', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [verse, chorus] })],
            selectedTrackId: 'track-1',
        });
        vi.mocked(selectClip).mockImplementationOnce((clipId) => {
            clipSelectionStore.set({ ...clipSelectionStore.value!, selectedClipId: clipId });
        });
        renderWithTooltip(<ClipView />);

        const before = openClipMenu('Verse');
        fireEvent.keyDown(screen.getByRole('menuitemradio', { name: /^Chorus / }), { key: 'Enter' });

        const after = screen.getByRole('button', { name: /^Chorus / });
        await waitFor(() => expect(after).toHaveFocus());
        expectSlotNode(after, before);
    });

    it.each([
        { from: 'midi' as const, to: 'audio' as const },
        { from: 'audio' as const, to: 'midi' as const },
    ])('leaves Space to the transport after the pointer chooses an $to clip from $from', async ({ from, to }) => {
        const verse = makeClip({ id: 'verse', name: 'Verse', type: from });
        const chorus = makeClip({ id: 'chorus', name: 'Chorus', type: to });
        clipSelectionStore.set({ selectedClipId: 'verse', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [verse, chorus] })],
            selectedTrackId: 'track-1',
        });
        vi.mocked(selectClip).mockImplementationOnce((clipId) => {
            clipSelectionStore.set({ ...clipSelectionStore.value!, selectedClipId: clipId });
        });
        vi.mocked(executeUserAppAction).mockClear();
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        registerHandlerMap({
            togglePlayback: {
                executionKind: 'runtime',
                undoable: false,
                execute: () => {},
                describe: () => ({ label: 'togglePlayback' }),
            },
        });
        onTestFinished(() => {
            clearHandlerRegistry();
            projectStore.set(structuredClone(defaultProjectStoreState));
        });
        renderWithTooltip(<ClipViewWithShortcuts />);

        fireEvent.pointerDown(screen.getByRole('button', { name: /^Verse / }), { pointerId: 1 });
        const menu = screen.getByRole('menu');
        await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
        const row = screen.getByRole('menuitemradio', { name: /^Chorus / });
        // A closed menu hands its focus back later, and says so on its own element when it does.
        const focusHandedBack = new Promise<void>((resolve) => {
            menu.addEventListener('focusScope.autoFocusOnUnmount', () => resolve(), { once: true });
        });
        fireEvent.pointerDown(row, { pointerId: 1 });
        fireEvent.pointerUp(row, { pointerId: 1 });
        fireEvent.click(row);
        await act(() => focusHandedBack);
        fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ' });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('counts a written note in the slot without rendering the editor again', async () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);
        // The view reads the tracks once in each of its renders.
        const viewRenders = vi.mocked(useTracks).mock.calls.length;

        act(() =>
            midiStore.set({
                notesByClipId: {
                    'clip-midi': [{ id: 'note-a', pitch: 60, startBeat: 0, duration: 1, velocity: 80 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            })
        );

        await waitFor(() => expect(screen.getByTestId('selected-clip-note-count')).toHaveTextContent('1 note'));
        expect(vi.mocked(useTracks).mock.calls).toHaveLength(viewRenders);
        act(() => midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} }));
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
        openClipMenu('Clip A');

        expect(screen.getByRole('menuitemradio', { name: /^Clip A / })).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('menuitemradio', { name: /^Clip B / })).toHaveAttribute('aria-checked', 'false');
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

    it('should toggle ClipEditorTray on and off from the first lane switch', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const toggleButton = screen.getByTestId('toggle-automation-tray-button');
        expect(toggleButton).toBeInTheDocument();
        expect(toggleButton).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('clip-editor-tray')).toBeInTheDocument();

        fireEvent.click(toggleButton);

        expect(toggleButton).toHaveAttribute('aria-pressed', 'false');
        expect(screen.queryByTestId('clip-editor-tray')).not.toBeInTheDocument();

        fireEvent.click(toggleButton);

        expect(toggleButton).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('clip-editor-tray')).toBeInTheDocument();
    });

    it('should enforce min-h-[108px] floor on clip-editor-body-row', () => {
        const clip = makeClip({ id: 'clip-midi', name: 'Midi Clip', type: 'midi' });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [clip] })],
            selectedTrackId: 'track-1',
        });

        renderWithTooltip(<ClipView />);

        const bodyRow = screen.getByTestId('clip-editor-body-row');
        expect(bodyRow).toBeInTheDocument();
        expect(bodyRow.className).toContain('min-h-[108px]');
    });
});
