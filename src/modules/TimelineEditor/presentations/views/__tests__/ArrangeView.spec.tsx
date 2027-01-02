import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { adjustmentLayerStore, markerStore, setScrollX } from '#/modules/Arrangement/stores';
import {
    getTimelineHorizontalContentWidth,
    importMidiFile,
    setTimelineHorizontalScrollbarScrollX,
} from '#/modules/Arrangement/useCases';
import { decodeAudioFile, discardDecodedAudioFile } from '#/modules/AudioEngine/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { defaultWorkspaceState } from '#/modules/WorkspaceShell/stores';
import { setSessionViewWidth, setTrackListWidth, updateWorkspaceState } from '#/modules/WorkspaceShell/useCases';
import { MIN_TIMELINE_COLUMN_WIDTH, MIN_TRACK_LIST_WIDTH } from '#/utils/Layout/allocateMainFirstWidths';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip, type Track } from '../../../models/TrackViewTypes';
import { useTracks } from '../../hooks/useTracks';
import { useWorkspaceState } from '../../hooks/useWorkspaceState';
import { ArrangeView } from '../ArrangeView';

const preferencesMocks = vi.hoisted(() => ({
    store: {
        value: {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 28,
        },
    },
    setTimelineMinimapHeight: vi.fn(),
}));

// What a case puts in a store, over the fallback the view would otherwise read.
const storeValues = vi.hoisted(() => new Map<unknown, unknown>());
const chordPickerMocks = vi.hoisted(() => ({
    openChordPicker: vi.fn(),
    menuOpenerRef: { current: null },
    setShowAddMenu: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: { value: unknown }, fallback?: unknown) => {
        if (store === preferencesMocks.store) {
            return preferencesMocks.store.value;
        }
        return storeValues.get(store) ?? fallback ?? store.value;
    }),
}));

vi.mock('../Timeline/chordTrack/useChordTrackController', () => ({
    useChordTrackController: () => ({
        showAddMenu: false,
        menuOpenerRef: chordPickerMocks.menuOpenerRef,
        setShowAddMenu: chordPickerMocks.setShowAddMenu,
    }),
    openChordPicker: chordPickerMocks.openChordPicker,
}));

vi.mock('../Timeline/ChordTimelinePicker', () => ({
    ChordTimelinePicker: () => null,
}));

// Non-spread listing of only the names ArrangeView imports — avoids loading real
// TimelineSurface / TrackListView and the incidental Arrangement / AudioEngine
// useCases barrel walk their modules pull in. A listing factory must still include
// every name ArrangeView actually imports, or render hits `undefined` (#1393).
vi.mock('#/modules/Arrangement/presentations/views', () => ({
    AdjustmentLayerStrip: () => <div data-testid="adjustment-layer-strip">Adjustment Layer Strip</div>,
    getAdjustmentLayerStripHeight: (layerCount: number) => layerCount * 20,
    TimelineSurface: () => <div data-testid="timeline-surface">Timeline Surface</div>,
    TimelineMinimap: ({ height, controlsId }: { height: number; controlsId?: string }) => (
        <div data-testid="timeline-minimap" data-height={height} data-controls={controlsId}>
            Timeline Minimap
        </div>
    ),
    ArrangementBar: ({ focusAfterCollapse }: { focusAfterCollapse?: () => void }) => (
        <div data-testid="arrangement-bar">
            <button type="button" onClick={focusAfterCollapse}>
                Empty the section bar
            </button>
        </div>
    ),
    getArrangementBarHeight: (sectionCount: number) => (sectionCount > 0 ? 21 : 0),
    BeatRulerBar: ({ height }: { height: number }) => (
        <div data-testid="beat-ruler" aria-label="Beat ruler" data-height={height}>
            Beat Ruler
        </div>
    ),
    BEAT_RULER_HEIGHT: 22,
    TimelineChromeSurface: ({
        children,
        className,
        style,
        'aria-label': ariaLabel,
        'aria-hidden': ariaHidden,
        'data-testid': testId,
    }: {
        children?: React.ReactNode;
        className?: string;
        style?: React.CSSProperties;
        'aria-label'?: string;
        'aria-hidden'?: boolean | 'true' | 'false';
        'data-testid'?: string;
    }) => (
        <div className={className} style={style} aria-label={ariaLabel} aria-hidden={ariaHidden} data-testid={testId}>
            {children}
        </div>
    ),
    TrackListView: ({
        style,
        extraHeaderHeight,
        onAddChord,
    }: {
        style?: React.CSSProperties;
        extraHeaderHeight?: number;
        onAddChord?: (opener: HTMLElement | null) => void;
    }) => (
        <div data-testid="track-list-view" style={style} data-extra-height={extraHeaderHeight}>
            <button type="button" onClick={(event) => onAddChord?.(event.currentTarget)}>
                Add chord
            </button>
        </div>
    ),
    TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT: 10,
}));

// Non-spread listing of only SessionView — avoids loading LoopStationPanel from
// the SessionLauncher views barrel and its incidental Transport/Arrangement/
// AudioEngine useCases barrel walk.
vi.mock('#/modules/SessionLauncher/presentations/views', () => ({
    SessionView: () => <div data-testid="session-view">Session</div>,
}));

vi.mock('#/modules/Preferences/stores', () => ({
    preferencesStore: preferencesMocks.store,
    normalizeTimelineMinimapHeight: (height: number) => Math.min(160, Math.max(28, Math.round(height))),
    TIMELINE_MINIMAP_DEFAULT_HEIGHT: 28,
}));

vi.mock('#/modules/Preferences/useCases', () => ({
    setTimelineMinimapHeight: preferencesMocks.setTimelineMinimapHeight,
    TRACK_HEIGHT_VALUES: { compact: 40, normal: 64, large: 96 },
    defaultPreferences: {},
    gridSnapBeats: vi.fn(() => 0),
    setTrackHeight: vi.fn(),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    timelineViewStore: { value: { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true } },
    setScrollX: vi.fn(),
    markerStore: { value: { markers: [], sections: [] } },
}));

vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    chordTrackStore: { value: { enabled: false, events: [] } },
    defaultChordTrackState: { enabled: false, events: [] },
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: { value: { tempo: 120 } },
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({ tracks: [] })),
}));

vi.mock('../../hooks/useWorkspaceState', () => ({
    useWorkspaceState: vi.fn(() => ({
        trackListOpen: true,
        trackListWidth: 200,
        scratchPadOpen: false,
        scratchPadHeight: 150,
    })),
}));

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    closeScratchPad: vi.fn(),
    updateWorkspaceState: vi.fn(),
    setSessionViewWidth: vi.fn(),
    setTrackListWidth: vi.fn(),
    closeCollaborationPanel: vi.fn(),
    onScrollToPlayhead: vi.fn(),
    onZoomToFit: vi.fn(),
    onZoomToSelection: vi.fn(),
    setWorkspaceMode: vi.fn(),
}));

vi.mock('../../components/ResizeHandle', async () => {
    const { DragResizeHandle } = await import('#/components/ui/DragResizeHandle');
    return {
        ResizeHandle: ({
            direction,
            label,
            valueNow,
            valueMin,
            valueMax,
            onResize,
            onSetSize,
            onResizeEnd,
        }: {
            direction: 'horizontal' | 'vertical';
            label: string;
            valueNow: number;
            valueMin: number;
            valueMax: number;
            onResize: (delta: number) => void;
            onSetSize: (size: number) => void;
            onResizeEnd: () => void;
        }) => (
            <DragResizeHandle
                direction={direction}
                aria-label={label}
                aria-valuenow={Math.round(valueNow)}
                aria-valuemin={valueMin}
                aria-valuemax={valueMax}
                onResize={onResize}
                onSetSize={onSetSize}
                onResizeEnd={onResizeEnd}
            />
        ),
    };
});

vi.mock('../TimelineMinimapResizeHandle', () => ({
    TimelineMinimapResizeHandle: ({
        height,
        persistedHeight,
        onPreview,
        onCommit,
        onCancel,
    }: {
        height: number;
        persistedHeight: number;
        onPreview: (height: number) => void;
        onCommit: (height: number) => void;
        onCancel: () => void;
    }) => (
        <div
            role="separator"
            aria-label="Resize timeline minimap"
            data-testid="timeline-minimap-resize-handle"
            data-height={height}
            data-persisted-height={persistedHeight}
            onPointerMove={() => onPreview(96)}
            onPointerUp={() => onCommit(96)}
            onPointerCancel={onCancel}
        />
    ),
}));

vi.mock('../Timeline/ChordTrackLane', () => ({
    ChordTrackLane: () => <div data-testid="chord-track-lane">Chord Track Lane</div>,
    CHORD_TRACK_LANE_HEIGHT: 20,
}));

vi.mock('../Timeline/ScratchPadView', () => ({
    ScratchPadView: ({
        height,
        collapsed,
        onCollapsedChange,
    }: {
        height: number;
        collapsed: boolean;
        onCollapsedChange: (collapsed: boolean) => void;
    }) => (
        <div data-testid="scratch-pad-view" data-collapsed={collapsed} style={{ height }}>
            Scratch Pad
            <button type="button" onClick={() => onCollapsedChange(!collapsed)}>
                Toggle scratch pad collapse
            </button>
        </div>
    ),
}));

vi.mock('../ArrangeEmptyStateShell', () => ({
    ArrangeEmptyStateShell: ({ children }: { children: React.ReactNode }) => (
        <div data-testid="empty-state-shell">{children}</div>
    ),
}));

// ArrangeView imports createTrack/importMidiFile from the Arrangement
// useCases barrel and decodeAudioFile from the AudioEngine useCases barrel —
// mock those exact specifiers so the drop handler is fully driveable. The
// model factory hands out incrementing ids so each batched creation names a
// distinct track, exactly as the real factory would.
let createdTrackCounter = 0;
vi.mock('#/modules/Arrangement/useCases', () => ({
    createTrack: vi.fn((input: { name: string; kind: string }) => {
        createdTrackCounter += 1;
        return {
            id: `track-${createdTrackCounter}`,
            name: input.name,
            kind: input.kind,
            color: '#000000',
            activeAlternativeId: 'alt-1',
        };
    }),
    importMidiFile: vi.fn(),
    getTimelineHorizontalContentWidth: vi.fn(() => 3072),
    setTimelineHorizontalScrollbarScrollX: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppActionBatch: vi.fn(),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    decodeAudioFile: vi.fn(),
    discardDecodedAudioFile: vi.fn(),
}));

const projectEpoch = vi.hoisted(() => {
    let epoch = 0;
    let latest: { isCurrent: () => boolean } | null = null;
    const makeAuthority = () => {
        const capturedEpoch = epoch;
        return { isCurrent: () => epoch === capturedEpoch };
    };
    return {
        advance: () => {
            epoch += 1;
        },
        capture: vi.fn(() => {
            latest = makeAuthority();
            return latest;
        }),
        currentAuthority: makeAuthority,
        latest: () => latest,
        reset: () => {
            epoch = 0;
            latest = null;
        },
    };
});
vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: projectEpoch.capture,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const makeClip = ({ endBeat }: { endBeat: number }): Clip => ({
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Clip 1',
    startBeat: 0,
    endBeat,
    type: 'audio',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#7c3aed',
    locked: false,
    muted: false,
});

const makeTrack = ({ clipEndBeat }: { clipEndBeat: number }): Track => ({
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: '#7c3aed',
    clips: [makeClip({ endBeat: clipEndBeat })],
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

/** The plain scrollbar is the bottom strip only while the minimap preference is off. */
const hideMinimap = (): void => {
    preferencesMocks.store.value = {
        preferencesSchemaVersion: 1,
        showMinimap: false,
        timelineMinimapHeight: 28,
    };
};

const renderOverflowingTimeline = (): HTMLElement => {
    hideMinimap();
    vi.mocked(getTimelineHorizontalContentWidth).mockReturnValue(4800);
    vi.mocked(useTracks).mockReturnValue({
        tracks: [makeTrack({ clipEndBeat: 400 })],
        selectedTrackId: 'track-1',
    });

    render(<ArrangeView />);

    const thumb = document.querySelector('.daw-scrollbar-thumb');
    if (!(thumb instanceof HTMLElement)) {
        throw new TypeError('Expected horizontal scrollbar thumb to render');
    }
    return thumb;
};

const readFirstScrollbarCall = (): { scrollX: number; maxScrollX: number } => {
    const input = vi.mocked(setTimelineHorizontalScrollbarScrollX).mock.calls[0]?.[0];
    if (!input) {
        throw new Error('Expected horizontal scrollbar write use case to be called');
    }
    return input;
};

const expectValueWithinAnnouncedBounds = (separator: HTMLElement): void => {
    const now = Number(separator.getAttribute('aria-valuenow'));
    expect(now).toBeGreaterThanOrEqual(Number(separator.getAttribute('aria-valuemin')));
    expect(now).toBeLessThanOrEqual(Number(separator.getAttribute('aria-valuemax')));
};

describe('ArrangeView', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        storeValues.clear();
        // One section, so the section bar takes its row.
        storeValues.set(markerStore, { markers: [], sections: [{ id: 's1' }] });
        projectEpoch.reset();
        createdTrackCounter = 0;
        vi.mocked(executeAppActionBatch).mockResolvedValue({
            status: 'committed',
            actions: [],
        });
        Object.defineProperty(window, 'innerWidth', {
            configurable: true,
            value: 1000,
        });
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 1000,
        });
        vi.mocked(useTracks).mockReturnValue({ tracks: [], selectedTrackId: null });
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 200,
            scratchPadOpen: false,
            scratchPadHeight: 150,
        });
        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 28,
        };
    });

    afterEach(() => {
        fireEvent.mouseUp(window);
        vi.restoreAllMocks();
    });

    it('should render without crashing', () => {
        render(<ArrangeView />);
        // When no user tracks, shows empty state
        expect(screen.getByTestId('empty-state-shell')).toBeInTheDocument();
    });

    it('should show empty state when no user tracks exist', () => {
        render(<ArrangeView />);
        expect(screen.getByText('Add your first track')).toBeInTheDocument();
    });

    it('shows the empty arrangement when the only track is a VCA, which has no row', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [{ ...makeTrack({ clipEndBeat: 0 }), id: 'vca-1', name: 'VCA 1', kind: 'vca', clips: [] }],
            selectedTrackId: null,
        });

        render(<ArrangeView />);

        expect(screen.getByText('Add your first track')).toBeInTheDocument();
    });

    it('should render add audio track button', () => {
        render(<ArrangeView />);
        expect(screen.getByText('Audio')).toBeInTheDocument();
    });

    it('should render add MIDI track button', () => {
        render(<ArrangeView />);
        expect(screen.getByText('MIDI')).toBeInTheDocument();
    });

    it('names each first track choice from its title and description', () => {
        render(<ArrangeView />);
        expect(screen.getByRole('button', { name: 'Audio Record or import' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'MIDI Keys & synths' })).toBeInTheDocument();
    });

    it('should render drop hint', () => {
        render(<ArrangeView />);
        expect(screen.getByText(/Drop audio or MIDI files here/)).toBeInTheDocument();
    });

    const dropFiles = (files: File[]): void => {
        const dropZone = screen.getByText(/Drop audio or MIDI files here/).closest('[class*="absolute"]');
        fireEvent.drop(dropZone as Element, {
            dataTransfer: { files, types: ['Files'] },
        });
    };

    it('does not create an orphan track when an audio file fails to decode', async () => {
        // Regression: decode must happen before addTrack so a decode failure
        // never leaves an empty track behind. Previously addTrack ran first and
        // the catch block only toasted, orphaning the empty track.
        vi.mocked(decodeAudioFile).mockRejectedValueOnce(new Error('corrupt'));

        render(<ArrangeView />);
        const badFile = new File([new Uint8Array([1, 2, 3])], 'broken.wav', { type: 'audio/wav' });
        dropFiles([badFile]);

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('broken.wav'), 'error');
        });
        expect(executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('creates the track and clip only after a successful decode', async () => {
        vi.mocked(decodeAudioFile).mockResolvedValueOnce({
            id: 'buf-1',
            buffer: { duration: 2 } as AudioBuffer,
        });

        render(<ArrangeView />);
        const goodFile = new File([new Uint8Array([1, 2, 3])], 'kick.wav', { type: 'audio/wav' });
        dropFiles([goodFile]);

        await waitFor(() => {
            expect(executeAppActionBatch).toHaveBeenCalledTimes(1);
        });
        const actions = vi.mocked(executeAppActionBatch).mock.calls[0]?.[0] as Array<{
            type: string;
            payload: Record<string, unknown>;
        }>;
        const addTrackAction = actions.find((candidate) => candidate.type === 'addTrack');
        expect(addTrackAction?.payload).toEqual(expect.objectContaining({ name: 'kick', kind: 'audio' }));
        expect(actions.find((candidate) => candidate.type === 'addClip')?.payload).toEqual(
            expect.objectContaining({
                trackId: addTrackAction?.payload.id,
                audioBufferId: 'buf-1',
                type: 'audio',
            })
        );
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('reports a failed MIDI import instead of silently dropping every remaining file', async () => {
        // Regression: an unguarded `await importMidiFile(...)` inside the drop
        // loop meant one bad .mid threw past every remaining file in the same
        // drop — the audio branch already had this catch, MIDI did not.
        vi.mocked(importMidiFile).mockRejectedValueOnce(new Error('bad midi'));
        vi.mocked(decodeAudioFile).mockResolvedValueOnce({
            id: 'buf-1',
            buffer: { duration: 2 } as AudioBuffer,
        });

        render(<ArrangeView />);
        const badMidi = new File([new Uint8Array([1, 2, 3])], 'broken.mid', { type: 'audio/midi' });
        const goodAudio = new File([new Uint8Array([1, 2, 3])], 'kick.wav', { type: 'audio/wav' });
        dropFiles([badMidi, goodAudio]);

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('broken.mid'), 'error');
        });
        // The file dropped alongside the bad one must still import.
        const actions = vi.mocked(executeAppActionBatch).mock.calls[0]?.[0] as Array<{
            type: string;
            payload: Record<string, unknown>;
        }>;
        expect(actions.find((candidate) => candidate.type === 'addTrack')?.payload).toEqual(
            expect.objectContaining({ name: 'kick', kind: 'audio' })
        );
        expect(actions.find((candidate) => candidate.type === 'addClip')).toBeDefined();
    });

    it('keeps a forwarded MIDI continuation bound to its drop epoch', async () => {
        vi.mocked(importMidiFile).mockImplementationOnce(async (_file, options) => {
            expect(options.shouldContinue()).toBe(true);
            projectEpoch.advance();
            expect(options.shouldContinue()).toBe(false);
            return 'superseded';
        });

        render(<ArrangeView />);
        const goodMidi = new File([new Uint8Array([1, 2, 3])], 'melody.mid', { type: 'audio/midi' });
        dropFiles([goodMidi]);

        await waitFor(() => expect(importMidiFile).toHaveBeenCalledTimes(1));
        const originalOptions = vi.mocked(importMidiFile).mock.calls[0]?.[1];
        expect(originalOptions?.shouldContinue()).toBe(false);

        const successorMidi = new File([new Uint8Array([4, 5, 6])], 'successor.mid', { type: 'audio/midi' });
        vi.mocked(importMidiFile).mockResolvedValueOnce('completed');
        dropFiles([successorMidi]);

        await waitFor(() => expect(importMidiFile).toHaveBeenCalledTimes(2));
        const successorOptions = vi.mocked(importMidiFile).mock.calls[1]?.[1];
        expect(successorOptions?.shouldContinue()).toBe(true);
        expect(notifyUser).not.toHaveBeenCalled();
        expect(executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('discards every uncommitted parallel decode when the initiating project is superseded', async () => {
        let resolveFirst!: (value: { id: string; buffer: AudioBuffer }) => void;
        let resolveSecond!: (value: { id: string; buffer: AudioBuffer }) => void;
        vi.mocked(decodeAudioFile)
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
            )
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    resolveSecond = resolve;
                })
            );
        render(<ArrangeView />);
        const first = new File(['first'], 'first.wav', { type: 'audio/wav' });
        const second = new File(['second'], 'second.wav', { type: 'audio/wav' });
        dropFiles([first, second]);
        await waitFor(() => expect(decodeAudioFile).toHaveBeenCalledTimes(2));

        resolveFirst({ id: 'audio-first', buffer: { duration: 1 } as AudioBuffer });
        projectEpoch.advance();
        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
        expect(projectEpoch.currentAuthority().isCurrent()).toBe(true);
        resolveSecond({ id: 'audio-second', buffer: { duration: 1 } as AudioBuffer });

        await waitFor(() => {
            expect(discardDecodedAudioFile).toHaveBeenCalledWith('audio-first');
            expect(discardDecodedAudioFile).toHaveBeenCalledWith('audio-second');
        });
        expect(executeAppActionBatch).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        vi.mocked(decodeAudioFile).mockResolvedValueOnce({
            id: 'audio-successor',
            buffer: { duration: 1 } as AudioBuffer,
        });
        const successor = new File(['successor'], 'successor.wav', { type: 'audio/wav' });
        dropFiles([successor]);

        await waitFor(() => {
            const actions = vi.mocked(executeAppActionBatch).mock.calls[0]?.[0] as Array<{
                type: string;
                payload: Record<string, unknown>;
            }>;
            expect(actions.find((candidate) => candidate.type === 'addClip')?.payload).toEqual(
                expect.objectContaining({ trackId: 'track-1', audioBufferId: 'audio-successor' })
            );
        });
        expect(projectEpoch.latest()?.isCurrent()).toBe(true);
    });

    it('preserves an earlier committed decode when a later MIDI import supersedes the drop', async () => {
        vi.mocked(decodeAudioFile)
            .mockResolvedValueOnce({ id: 'audio-committed', buffer: { duration: 1 } as AudioBuffer })
            .mockResolvedValueOnce({ id: 'audio-pending', buffer: { duration: 1 } as AudioBuffer });
        vi.mocked(importMidiFile).mockImplementationOnce(async () => {
            projectEpoch.advance();
            return 'superseded';
        });
        render(<ArrangeView />);
        const first = new File(['first'], 'first.wav', { type: 'audio/wav' });
        const midi = new File(['midi'], 'switch.mid', { type: 'audio/midi' });
        const pending = new File(['pending'], 'pending.wav', { type: 'audio/wav' });

        dropFiles([first, midi, pending]);

        await waitFor(() => expect(discardDecodedAudioFile).toHaveBeenCalledWith('audio-pending'));
        const committedActions = vi
            .mocked(executeAppActionBatch)
            .mock.calls.flatMap((call) => call[0] as Array<{ type: string; payload: Record<string, unknown> }>);
        expect(committedActions.find((candidate) => candidate.type === 'addClip')?.payload).toEqual(
            expect.objectContaining({ trackId: 'track-1', audioBufferId: 'audio-committed' })
        );
        expect(discardDecodedAudioFile).not.toHaveBeenCalledWith('audio-committed');
        expect(committedActions.filter((candidate) => candidate.type === 'addTrack')).toHaveLength(1);
        expect(notifyUser).not.toHaveBeenCalled();
        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
        expect(projectEpoch.currentAuthority().isCurrent()).toBe(true);
    });

    it('reserves the horizontal scrollbar strip even when the content fits, without a thumb', () => {
        // The track list ends with a spacer of this height, so the two columns
        // only share a scroll range if the strip never appears or disappears.
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 8 })],
            selectedTrackId: 'track-1',
        });

        // jsdom lays nothing out; give the timeline column a width wider than the
        // 256-beat minimum content (3072px) so nothing overflows.
        const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(5000);
        hideMinimap();

        try {
            render(<ArrangeView />);

            const strip = screen.getByTestId('timeline-horizontal-scrollbar');
            expect(strip).toHaveStyle({ height: '10px' });
            expect(strip).toHaveAttribute('aria-hidden', 'true');
            expect(strip).not.toHaveAttribute('aria-label');
            expect(document.querySelector('.daw-scrollbar-thumb')).not.toBeInTheDocument();
        } finally {
            clientWidth.mockRestore();
        }
    });

    it('labels the strip as the horizontal scrollbar while the content overflows', () => {
        renderOverflowingTimeline();

        const strip = screen.getByTestId('timeline-horizontal-scrollbar');
        expect(strip).toHaveStyle({ height: '10px' });
        expect(strip).toHaveAttribute('aria-label', 'Timeline horizontal scrollbar');
        expect(strip).not.toHaveAttribute('aria-hidden');
    });

    it('leaves the arrangement row and timeline column free of intrinsic-height floors', () => {
        // `min-height: min-content` made the arrangement as tall as every track
        // and pushed the bottom panels out of the window. The shell now floors
        // the arrangement explicitly.
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 8 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        // The row sits in the well, which sits in the frame that fills the height.
        const row = screen.getByTestId('track-list-view').parentElement;
        const column = screen.getByTestId('timeline-surface').parentElement;
        expect(row?.parentElement).toHaveClass('h-full');
        // The row has no height class of its own: the frame stretches it.
        expect(row?.parentElement).toHaveClass('items-stretch');
        expect(row).not.toHaveClass('min-h-min');
        expect(row?.parentElement).not.toHaveClass('min-h-min');
        expect(column).not.toHaveClass('min-h-min');
    });

    // The band over the track column and the rows over the timeline must end at the same height.
    it.each([
        { markers: false, sections: false, chords: false, layers: 0, minimap: false },
        { markers: true, sections: false, chords: false, layers: 0, minimap: false },
        { markers: false, sections: true, chords: false, layers: 0, minimap: false },
        { markers: false, sections: false, chords: true, layers: 0, minimap: false },
        { markers: false, sections: false, chords: false, layers: 2, minimap: false },
        { markers: false, sections: true, chords: false, layers: 0, minimap: true },
        { markers: true, sections: true, chords: true, layers: 2, minimap: true },
    ])(
        'gives the track list band the height of the timeline rows (markers $markers, sections $sections, chords $chords, layers $layers, minimap $minimap)',
        ({ markers, sections, chords, layers, minimap }) => {
            preferencesMocks.store.value = {
                preferencesSchemaVersion: 1,
                showMinimap: minimap,
                timelineMinimapHeight: 72,
            };
            storeValues.set(markerStore, {
                markers: markers ? [{ id: 'm1' }] : [],
                sections: sections ? [{ id: 's1' }] : [],
            });
            storeValues.set(chordTrackStore, { enabled: chords, events: [] });
            storeValues.set(adjustmentLayerStore, { layers: Array.from({ length: layers }, (_, id) => ({ id })) });
            vi.mocked(useTracks).mockReturnValue({
                tracks: [makeTrack({ clipEndBeat: 32 })],
                selectedTrackId: 'track-1',
            });

            render(<ArrangeView />);

            // The heights the mocked rows stand for. The strip draws nothing without a layer. The
            // ruler on its own is taller than under or over another row.
            const rulerHeight = sections || chords || layers > 0 ? 22 : 32;
            expect(screen.getByTestId('beat-ruler')).toHaveAttribute('data-height', String(rulerHeight));
            const rowHeights: [string, number][] = [
                ['arrangement-bar', sections ? 21 : 0],
                ['beat-ruler', rulerHeight],
                ['chord-track-lane', 20],
                ['adjustment-layer-strip', layers * 20],
            ];
            const shown = rowHeights.filter(([testId]) => screen.queryByTestId(testId) !== null);
            const total = shown.reduce((sum, [, height]) => sum + height, 0);

            expect(screen.getByTestId('track-list-view')).toHaveAttribute('data-extra-height', String(total));
            expect(screen.queryByTestId('chord-track-lane') !== null).toBe(chords);
        }
    );

    it('focuses the beat ruler, out of the tab order, when the section bar empties under the focus', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });
        render(<ArrangeView />);
        const ruler = screen.getByLabelText('Beat ruler');

        fireEvent.click(screen.getByRole('button', { name: 'Empty the section bar' }));

        expect(ruler).toHaveFocus();
        fireEvent.blur(ruler);
        expect(ruler).not.toHaveAttribute('tabindex');
    });

    it('opens the chord picker for the track list without adding a chord row', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });
        render(<ArrangeView />);
        const key = screen.getByRole('button', { name: 'Add chord' });

        fireEvent.click(key);

        const { menuOpenerRef, setShowAddMenu } = chordPickerMocks;
        expect(chordPickerMocks.openChordPicker).toHaveBeenCalledWith({ menuOpenerRef, setShowAddMenu }, key);
        expect(screen.queryByTestId('chord-track-lane')).not.toBeInTheDocument();
    });

    it('should coalesce horizontal scrollbar drag writes through the Arrangement use case', () => {
        const frameCallbacks: FrameRequestCallback[] = [];
        const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frameCallbacks.push(callback);
            return 7;
        });

        const thumb = renderOverflowingTimeline();

        fireEvent.mouseDown(thumb, { clientX: 0 });
        fireEvent.mouseMove(window, { clientX: 100 });
        fireEvent.mouseMove(window, { clientX: 200 });

        expect(requestAnimationFrameSpy).toHaveBeenCalledTimes(1);
        expect(setTimelineHorizontalScrollbarScrollX).not.toHaveBeenCalled();
        expect(setScrollX).not.toHaveBeenCalled();

        const frameCallback = frameCallbacks.at(0);
        if (!frameCallback) {
            throw new Error('Expected scrollbar drag to schedule a frame');
        }
        frameCallback(0);

        const call = readFirstScrollbarCall();
        expect(call.scrollX).toBeCloseTo(960);
        expect(call.maxScrollX).toBe(3800);
        expect(setScrollX).not.toHaveBeenCalled();
    });

    it('should commit the pending horizontal scrollbar drag synchronously on mouseup through the Arrangement use case', () => {
        const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(9);
        const cancelAnimationFrameSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

        const thumb = renderOverflowingTimeline();

        fireEvent.mouseDown(thumb, { clientX: 0 });
        fireEvent.mouseMove(window, { clientX: 125 });

        expect(requestAnimationFrameSpy).toHaveBeenCalledTimes(1);
        expect(setTimelineHorizontalScrollbarScrollX).not.toHaveBeenCalled();

        fireEvent.mouseUp(window);

        expect(cancelAnimationFrameSpy).toHaveBeenCalledWith(9);
        const call = readFirstScrollbarCall();
        expect(call.scrollX).toBeCloseTo(600);
        expect(call.maxScrollX).toBe(3800);
        expect(setScrollX).not.toHaveBeenCalled();
    });

    it('exposes the thumb as a focusable horizontal scrollbar over the timeline column', () => {
        const thumb = renderOverflowingTimeline();

        expect(thumb).toHaveAttribute('role', 'scrollbar');
        expect(thumb).toHaveAttribute('tabindex', '0');
        expect(thumb).toHaveAttribute('aria-orientation', 'horizontal');
        expect(thumb).toHaveAttribute('aria-valuemin', '0');
        expect(thumb).toHaveAttribute('aria-valuemax', '3800');
        expect(thumb).toHaveAttribute('aria-valuenow', '0');
        const controlled = document.getElementById(thumb.getAttribute('aria-controls') ?? '');
        expect(controlled).toContainElement(screen.getByTestId('arrangement-bar'));
    });

    it.each([
        ['ArrowRight', 12],
        ['PageDown', 1000],
        ['End', 3800],
        ['Home', 0],
    ])('scrolls the timeline from the focused thumb on %s and claims the key', (key, scrollX) => {
        const thumb = renderOverflowingTimeline();
        thumb.focus();

        const claimed = !fireEvent.keyDown(thumb, { key });

        expect(claimed).toBe(true);
        expect(readFirstScrollbarCall()).toEqual({ scrollX, maxScrollX: 3800 });
    });

    it.each([
        ['a', {}],
        ['ArrowRight', { shiftKey: true }],
        ['ArrowRight', { metaKey: true }],
    ])('leaves %s %o on the thumb to the window shortcut layer', (key, modifiers) => {
        const thumb = renderOverflowingTimeline();

        const claimed = !fireEvent.keyDown(thumb, { key, ...modifiers });

        expect(claimed).toBe(false);
        expect(setTimelineHorizontalScrollbarScrollX).not.toHaveBeenCalled();
    });

    it.each([true, false])(
        'has exactly one bottom strip under the canvas and over the scratch pad while showMinimap is %s',
        (showMinimap) => {
            preferencesMocks.store.value = {
                preferencesSchemaVersion: 1,
                showMinimap,
                timelineMinimapHeight: 28,
            };
            vi.mocked(useWorkspaceState).mockReturnValue({
                ...defaultWorkspaceState,
                scratchPadOpen: true,
                scratchPadHeight: 150,
            });
            vi.mocked(useTracks).mockReturnValue({
                tracks: [makeTrack({ clipEndBeat: 32 })],
                selectedTrackId: 'track-1',
            });

            render(<ArrangeView />);

            const present = showMinimap ? 'timeline-minimap' : 'timeline-horizontal-scrollbar';
            const strip = screen.getByTestId(present);
            const absent = showMinimap ? 'timeline-horizontal-scrollbar' : 'timeline-minimap';
            expect(screen.queryByTestId(absent)).not.toBeInTheDocument();
            const follows = Node.DOCUMENT_POSITION_FOLLOWING;
            expect(screen.getByTestId('timeline-surface').compareDocumentPosition(strip) & follows).toBe(follows);
            expect(strip.compareDocumentPosition(screen.getByTestId('scratch-pad-view')) & follows).toBe(follows);
        }
    );

    it('gives the strip a stored 28 as 18px, and the minimap the column it scrolls', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        const minimap = screen.getByTestId('timeline-minimap');
        expect(minimap.parentElement).toHaveStyle({ height: '18px' });
        const controlled = document.getElementById(minimap.getAttribute('data-controls') ?? '');
        expect(controlled).toContainElement(screen.getByTestId('arrangement-bar'));
    });

    it('projects one persisted minimap height across the canvas, separator, and track-list header', () => {
        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 72,
        };
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        expect(screen.getByTestId('timeline-minimap')).toHaveAttribute('data-height', '72');
        expect(screen.getByTestId('timeline-minimap-resize-handle')).toHaveAttribute('data-height', '72');
        expect(screen.getByTestId('timeline-minimap').parentElement).toHaveStyle({ height: '72px' });
        // The strip is under the lanes, so the band over the track column does not count it.
        expect(screen.getByTestId('track-list-view')).toHaveAttribute('data-extra-height', '43');
    });

    it('honors explicit visibility without mounting canvas, separator, or minimap header height', () => {
        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: false,
            timelineMinimapHeight: 72,
        };
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        expect(screen.queryByTestId('timeline-minimap')).not.toBeInTheDocument();
        expect(screen.queryByTestId('timeline-minimap-resize-handle')).not.toBeInTheDocument();
        expect(screen.getByTestId('track-list-view')).toHaveAttribute('data-extra-height', '43');
    });

    it('uses local drag preview atomically and commits only through the Preferences use case', () => {
        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 72,
        };
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);
        const handle = screen.getByTestId('timeline-minimap-resize-handle');
        fireEvent.pointerMove(handle);

        expect(screen.getByTestId('timeline-minimap')).toHaveAttribute('data-height', '96');
        expect(screen.getByTestId('timeline-minimap-resize-handle')).toHaveAttribute('data-height', '96');
        expect(screen.getByTestId('timeline-minimap').parentElement).toHaveStyle({ height: '96px' });
        expect(screen.getByTestId('track-list-view')).toHaveAttribute('data-extra-height', '43');
        expect(preferencesMocks.setTimelineMinimapHeight).not.toHaveBeenCalled();

        fireEvent.pointerUp(handle);
        expect(preferencesMocks.setTimelineMinimapHeight).toHaveBeenCalledTimes(1);
        expect(preferencesMocks.setTimelineMinimapHeight).toHaveBeenCalledWith(96);
    });

    it('publishes the live minimap preview height to the workspace and clears it when the preview ends', () => {
        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 72,
        };
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        const { rerender, unmount } = render(<ArrangeView />);
        expect(updateWorkspaceState).toHaveBeenLastCalledWith({ timelineMinimapPreviewHeight: null });

        fireEvent.pointerMove(screen.getByTestId('timeline-minimap-resize-handle'));
        expect(updateWorkspaceState).toHaveBeenLastCalledWith({ timelineMinimapPreviewHeight: 96 });

        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 88,
        };
        rerender(<ArrangeView />);
        expect(updateWorkspaceState).toHaveBeenLastCalledWith({ timelineMinimapPreviewHeight: null });

        fireEvent.pointerMove(screen.getByTestId('timeline-minimap-resize-handle'));
        expect(updateWorkspaceState).toHaveBeenLastCalledWith({ timelineMinimapPreviewHeight: 96 });
        unmount();
        expect(updateWorkspaceState).toHaveBeenLastCalledWith({ timelineMinimapPreviewHeight: null });
    });

    it('keeps the scratch pad collapsed state in the workspace rather than in the pad', () => {
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 200,
            scratchPadOpen: true,
            scratchPadCollapsed: true,
            scratchPadHeight: 150,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        expect(screen.getByTestId('scratch-pad-view')).toHaveAttribute('data-collapsed', 'true');
        fireEvent.click(screen.getByRole('button', { name: 'Toggle scratch pad collapse' }));
        expect(updateWorkspaceState).toHaveBeenCalledWith({ scratchPadCollapsed: false });
    });

    it('drops a stale local preview when a newer persisted height arrives', () => {
        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 72,
        };
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        const { rerender } = render(<ArrangeView />);
        fireEvent.pointerMove(screen.getByTestId('timeline-minimap-resize-handle'));
        expect(screen.getByTestId('timeline-minimap')).toHaveAttribute('data-height', '96');
        // The overview now lies under the lanes, so the band over the track column must not count it.
        expect(screen.getByTestId('track-list-view')).toHaveAttribute('data-extra-height', '43');

        preferencesMocks.store.value = {
            preferencesSchemaVersion: 1,
            showMinimap: true,
            timelineMinimapHeight: 88,
        };
        rerender(<ArrangeView />);

        expect(screen.getByTestId('timeline-minimap')).toHaveAttribute('data-height', '88');
        expect(screen.getByTestId('timeline-minimap').parentElement).toHaveStyle({ height: '88px' });
        expect(screen.getByTestId('track-list-view')).toHaveAttribute('data-extra-height', '43');
    });

    it('keeps a positive timeline column when the arrange row is narrower than the open track list', () => {
        // Leftover after default sidebar+inspector at a 640px CSS (200% UI scale) viewport.
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 150,
        });
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 220,
            scratchPadOpen: false,
            scratchPadHeight: 150,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        const trackListWidth = Number.parseFloat(screen.getByTestId('track-list-view').style.width);
        const timelineColumn = screen.getByTestId('timeline-surface').parentElement;
        expect(trackListWidth).toBeGreaterThan(0);
        expect(trackListWidth).toBeLessThan(220);
        // The track list's resize handle lies over its edge and takes no width of the row.
        expect(trackListWidth + MIN_TIMELINE_COLUMN_WIDTH).toBe(150);
        expect(timelineColumn).toHaveClass('min-w-0');
        expect(timelineColumn).toHaveStyle({ minWidth: `${MIN_TIMELINE_COLUMN_WIDTH}px` });
    });

    it('announces the shown width under a squeezed row and Home stores the minimum outright', () => {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 150,
        });
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 220,
            scratchPadOpen: false,
            scratchPadHeight: 150,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        const separator = screen.getByRole('separator', { name: 'Resize track list' });
        const shownWidth = Number.parseFloat(screen.getByTestId('track-list-view').style.width);
        expect(shownWidth).toBeLessThan(220);
        expect(separator).toHaveAttribute('aria-valuenow', String(Math.round(shownWidth)));

        fireEvent.keyDown(separator, { key: 'Home' });

        expect(setTrackListWidth).toHaveBeenLastCalledWith(MIN_TRACK_LIST_WIDTH);
        expectValueWithinAnnouncedBounds(screen.getByRole('separator', { name: 'Resize track list' }));
    });

    it('persists consecutive keyboard track-list width adjustments while updates are queued', () => {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 1600,
        });
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 220,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);
        const separator = screen.getByRole('separator', { name: 'Resize track list' });
        separator.focus();

        act(() => {
            fireEvent.keyDown(separator, { key: 'Home' });
            expect(setTrackListWidth).toHaveBeenLastCalledWith(136);
            vi.mocked(setTrackListWidth).mockClear();
            fireEvent.keyDown(separator, { key: 'ArrowRight' });
            fireEvent.keyDown(separator, { key: 'ArrowRight' });
        });

        expect(vi.mocked(setTrackListWidth).mock.calls).toEqual([[146], [156]]);
        expect(screen.getByTestId('track-list-view')).toHaveStyle({ width: '156px' });
        expect(separator).toHaveAttribute('aria-valuenow', '156');
        expect(separator).toHaveFocus();
    });

    it('starts a keyboard adjustment from a newer persisted track-list width', () => {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 1600,
        });
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 220,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        const { rerender } = render(<ArrangeView />);
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 300,
        });
        rerender(<ArrangeView />);
        fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize track list' }), { key: 'ArrowRight' });

        expect(setTrackListWidth).toHaveBeenLastCalledWith(310);
        expect(screen.getByTestId('track-list-view')).toHaveStyle({ width: '310px' });
    });

    it('announces the shown session width under a squeezed row and Home stores the minimum outright', () => {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 150,
        });
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: false,
            dualViewOpen: true,
            sessionViewWidth: 300,
            scratchPadOpen: false,
            scratchPadHeight: 150,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        const separator = screen.getByRole('separator', { name: 'Resize session view' });
        const shownWidth = Number.parseFloat(screen.getByTestId('session-view').parentElement?.style.width ?? '');
        expect(shownWidth).toBeLessThan(300);
        expect(separator).toHaveAttribute('aria-valuenow', String(Math.round(shownWidth)));
        expectValueWithinAnnouncedBounds(separator);

        fireEvent.keyDown(separator, { key: 'Home' });

        expect(setSessionViewWidth).toHaveBeenLastCalledWith(200);
        expectValueWithinAnnouncedBounds(screen.getByRole('separator', { name: 'Resize session view' }));
    });

    it('names the track list and session view separators and exposes their widths', () => {
        vi.mocked(useWorkspaceState).mockReturnValue({
            ...defaultWorkspaceState,
            trackListOpen: true,
            trackListWidth: 220,
            dualViewOpen: true,
            sessionViewWidth: 300,
            scratchPadOpen: false,
            scratchPadHeight: 150,
        });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ clipEndBeat: 32 })],
            selectedTrackId: 'track-1',
        });

        render(<ArrangeView />);

        const trackList = screen.getByRole('separator', { name: 'Resize track list' });
        const shownTrackListWidth = Number.parseFloat(screen.getByTestId('track-list-view').style.width);
        expect(trackList).toHaveAttribute('aria-valuenow', String(Math.round(shownTrackListWidth)));
        expect(trackList).toHaveAttribute('aria-valuemin', String(MIN_TRACK_LIST_WIDTH));
        expect(trackList).toHaveAttribute('aria-valuemax', '400');

        const session = screen.getByRole('separator', { name: 'Resize session view' });
        const shownSessionWidth = Number.parseFloat(
            screen.getByTestId('session-view').parentElement?.style.width ?? ''
        );
        expect(session).toHaveAttribute('aria-valuenow', String(Math.round(shownSessionWidth)));
        expect(session).toHaveAttribute('aria-valuemin', '200');
        expect(session).toHaveAttribute('aria-valuemax', '800');
    });
});
