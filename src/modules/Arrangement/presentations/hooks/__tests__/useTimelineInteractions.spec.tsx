import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { loopStationCapturePort } from '#/modules/Transport/ports';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { setWorkspaceEventBus } from '#/modules/WorkspaceShell/useCases';
import { resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { forEachMidiNoteRect, resolveMidiPitchWindow } from '../../../models/InlineMidiGeometry';
import { clipDragPreviewRef } from '../../../stores/clipDragPreviewRef';
import { useTimelineInteractions } from '../useTimelineInteractions';

type TrackStoreSubscribe = (typeof import('../../../stores/trackStore'))['trackStore']['subscribe'];

// Massive mock list
type MockStoreBox = { value: Record<string, unknown> };
const mocks = vi.hoisted(
    (): {
        broadcastPresence: ReturnType<typeof vi.fn>;
        zoomTimeline: ReturnType<typeof vi.fn>;
        setPlayheadFromClick: ReturnType<typeof vi.fn>;
        beginClipDrag: ReturnType<typeof vi.fn>;
        hitTestClip: ReturnType<typeof vi.fn>;
        hitTestTrack: ReturnType<typeof vi.fn>;
        hitTestClipEdge: ReturnType<typeof vi.fn>;
        snapToGrid: ReturnType<typeof vi.fn>;
        snapToGridOrClips: ReturnType<typeof vi.fn>;
        snapToZeroCrossing: ReturnType<typeof vi.fn>;
        getCachedAudioBuffer: ReturnType<typeof vi.fn>;
        setMarqueeSelection: ReturnType<typeof vi.fn>;
        toggleClipInSelection: ReturnType<typeof vi.fn>;
        selectClipWithFocus: ReturnType<typeof vi.fn>;
        clearClipSelection: ReturnType<typeof vi.fn>;
        setClipSelection: ReturnType<typeof vi.fn>;
        selectClip: ReturnType<typeof vi.fn>;
        setWorkspaceMode: ReturnType<typeof vi.fn>;
        toggleLoop: ReturnType<typeof vi.fn>;
        getTransportState: ReturnType<typeof vi.fn>;
        setLoopRegion: ReturnType<typeof vi.fn>;
        commitInlineAutomationPaint: ReturnType<typeof vi.fn>;
        commitInlineMidiNoteMove: ReturnType<typeof vi.fn>;
        pushUndoEntry: ReturnType<typeof vi.fn>;
        executeUserAppAction: ReturnType<typeof vi.fn>;
        selectTrack: ReturnType<typeof vi.fn>;
        addClip: ReturnType<typeof vi.fn>;
        removeClip: ReturnType<typeof vi.fn>;
        moveClip: ReturnType<typeof vi.fn>;
        buildTimelineRenderModel: ReturnType<typeof vi.fn>;
        getTrackAtY: ReturnType<typeof vi.fn>;
        canvasXToBeat: ReturnType<typeof vi.fn>;
        getContentY: ReturnType<typeof vi.fn>;
        tryPaintSubLane: ReturnType<typeof vi.fn>;
        paintAutoDragPoint: ReturnType<typeof vi.fn>;
        handleCutTool: ReturnType<typeof vi.fn>;
        handleDrawTool: ReturnType<typeof vi.fn>;
        handleAutomationTool: ReturnType<typeof vi.fn>;
        acceptGhostClip: ReturnType<typeof vi.fn>;
        toggleInlineEditing: ReturnType<typeof vi.fn>;
        duplicateClipCore: ReturnType<typeof vi.fn>;
        slipClipContent: ReturnType<typeof vi.fn>;
        planRippleInsert: ReturnType<typeof vi.fn>;
        rippleInsertClip: ReturnType<typeof vi.fn>;
        undoRippleInsertClip: ReturnType<typeof vi.fn>;
        planRippleMove: ReturnType<typeof vi.fn>;
        rippleMoveClip: ReturnType<typeof vi.fn>;
        getTrackStoreState: ReturnType<typeof vi.fn>;
        setTrackState: ReturnType<typeof vi.fn>;
        notifyUser: ReturnType<typeof vi.fn>;
        collaborationStoreValue: MockStoreBox;
        timelineViewStoreValue: MockStoreBox;
        workspaceStoreValue: MockStoreBox;
        clipSelectionStoreValue: MockStoreBox;
        trackStoreValue: MockStoreBox;
        midiStoreValue: {
            value: {
                notesByClipId: Record<
                    string,
                    Array<{ id: string; pitch: number; startBeat: number; duration: number; velocity: number }>
                >;
            };
        };
        preferencesStoreValue: MockStoreBox;
        inlineMidiNotePreviewRef: { current: unknown };
    } => ({
        broadcastPresence: vi.fn(),
        zoomTimeline: vi.fn(),
        setPlayheadFromClick: vi.fn(),
        beginClipDrag: vi.fn(),
        hitTestClip: vi.fn(),
        hitTestTrack: vi.fn(),
        hitTestClipEdge: vi.fn(),
        snapToGrid: vi.fn((buffer) => buffer),
        snapToGridOrClips: vi.fn((beat) => beat),
        snapToZeroCrossing: vi.fn((_, beat) => beat),
        getCachedAudioBuffer: vi.fn(() => null),
        setMarqueeSelection: vi.fn(),
        toggleClipInSelection: vi.fn(),
        selectClipWithFocus: vi.fn(),
        clearClipSelection: vi.fn(),
        setClipSelection: vi.fn(),
        selectClip: vi.fn(),
        setWorkspaceMode: vi.fn(),
        toggleLoop: vi.fn(),
        getTransportState: vi.fn(),
        setLoopRegion: vi.fn(),
        commitInlineAutomationPaint: vi.fn(),
        commitInlineMidiNoteMove: vi.fn(),
        pushUndoEntry: vi.fn(),
        executeUserAppAction: vi.fn(),
        selectTrack: vi.fn(),
        addClip: vi.fn(),
        removeClip: vi.fn(),
        moveClip: vi.fn(),
        buildTimelineRenderModel: vi.fn(),
        getTrackAtY: vi.fn(),
        canvasXToBeat: vi.fn((x) => x / 100),
        getContentY: vi.fn((y, state) => y + state),
        tryPaintSubLane: vi.fn(),
        paintAutoDragPoint: vi.fn(),
        handleCutTool: vi.fn(),
        handleDrawTool: vi.fn(),
        handleAutomationTool: vi.fn(),
        acceptGhostClip: vi.fn(),
        toggleInlineEditing: vi.fn(),
        duplicateClipCore: vi.fn(),
        slipClipContent: vi.fn(),
        planRippleInsert: vi.fn(),
        rippleInsertClip: vi.fn(),
        undoRippleInsertClip: vi.fn(),
        planRippleMove: vi.fn(),
        rippleMoveClip: vi.fn(),
        getTrackStoreState: vi.fn(),
        setTrackState: vi.fn(),
        notifyUser: vi.fn(),
        collaborationStoreValue: { value: { isEnabled: false } },
        timelineViewStoreValue: { value: { scrollY: 0, pixelsPerBeat: 100, scrollX: 0 } },
        workspaceStoreValue: {
            value: { activeTool: 'select', selectedClipIds: [], automationVisibility: 'hidden' },
        },
        clipSelectionStoreValue: {
            value: { selectedClipId: null, selectedClipIds: [], marqueeSelection: null },
        },
        trackStoreValue: { value: { tracks: [] } },
        midiStoreValue: { value: { notesByClipId: {} } },
        preferencesStoreValue: { value: {} },
        inlineMidiNotePreviewRef: { current: null },
    })
);

vi.mock('#/modules/Collaboration/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    broadcastPresence: mocks.broadcastPresence,
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
}));
vi.mock('#/modules/Collaboration/stores', () => ({
    collaborationStore: {
        get value() {
            return mocks.collaborationStoreValue.value;
        },
    },
}));
vi.mock('../../../stores/timelineViewStore', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    timelineViewStore: {
        get value() {
            return mocks.timelineViewStoreValue.value;
        },
    },
    zoomTimeline: mocks.zoomTimeline,
}));
vi.mock('../../../useCases/timelineInteractions/setPlayheadFromClick', () => ({
    setPlayheadFromClick: mocks.setPlayheadFromClick,
}));
vi.mock('../../../useCases/timelineInteractions/beginClipDrag', () => ({ beginClipDrag: mocks.beginClipDrag }));
vi.mock('../../../useCases/timelineInteractions/hitTestClip/hitTestClip', () => ({ hitTestClip: mocks.hitTestClip }));
vi.mock('../../../useCases/timelineInteractions/hitTestClip/hitTestTrack', () => ({
    hitTestTrack: mocks.hitTestTrack,
}));
vi.mock('../../../useCases/timelineInteractions/hitTestClipEdge', () => ({ hitTestClipEdge: mocks.hitTestClipEdge }));
vi.mock('../../../useCases/timelineInteractions/snapToGrid', () => ({ snapToGrid: mocks.snapToGrid }));
vi.mock('#/modules/WorkspaceShell/stores', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    workspaceStore: {
        get value() {
            return mocks.workspaceStoreValue.value;
        },
    },
}));
// One fixture carries both the active tool (workspace) and the ripple and
// automation-visibility fields (timeline editing), so each case seeds both.
vi.mock('../../../stores/timelineEditingStore', () => ({
    timelineEditingStore: {
        get value() {
            return mocks.workspaceStoreValue.value;
        },
    },
}));
vi.mock('../../../stores/clipSelectionStore', () => ({
    clipSelectionStore: {
        get value() {
            return mocks.clipSelectionStoreValue.value;
        },
    },
}));
vi.mock('#/modules/Preferences/stores', () => ({
    preferencesStore: {
        get value() {
            return mocks.preferencesStoreValue.value;
        },
    },
}));
vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    setWorkspaceMode: mocks.setWorkspaceMode,
}));
vi.mock('../../../stores/trackStore', () => ({
    trackStore: {
        get value() {
            return mocks.trackStoreValue.value;
        },
        // yeastStore subscribes to trackStore at module init (via the
        // Collaboration use-cases importOriginal chain); the box must offer
        // the subscription surface or suite collection crashes.
        subscribe: vi.fn<TrackStoreSubscribe>((_callback) => () => {}),
    },
}));
vi.mock('../../../useCases/clipSelection/toggleClipInSelection', () => ({
    toggleClipInSelection: mocks.toggleClipInSelection,
}));
vi.mock('../../../useCases/clipSelection/selectClipWithFocus', () => ({
    selectClipWithFocus: mocks.selectClipWithFocus,
}));
vi.mock('../../../useCases/clipSelection/clearClipSelection', () => ({ clearClipSelection: mocks.clearClipSelection }));
vi.mock('../../../useCases/clipSelection/setClipSelection', () => ({ setClipSelection: mocks.setClipSelection }));
vi.mock('../../../useCases/clipSelection/selectClip', () => ({ selectClip: mocks.selectClip }));
vi.mock('../../../useCases/clipSelection/setMarqueeSelection', () => ({
    setMarqueeSelection: mocks.setMarqueeSelection,
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    toggleLoop: mocks.toggleLoop,
    getTransportState: mocks.getTransportState,
    setLoopRegion: mocks.setLoopRegion,
}));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
    pushUndoEntry: mocks.pushUndoEntry,
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    getNotesForClip: (clipId: string) => mocks.midiStoreValue.value.notesByClipId[clipId] ?? [],
}));
vi.mock('#/modules/MIDI/stores', async () => {
    // Keep real validation and sanitation for the Project consumers reached
    // through this graph. The mocked store remains the interaction seam.
    const {
        frozenMidiTakeOccurrenceOriginBeat,
        frozenMidiTakeRepeatAt,
        frozenMidiTakeRepeats,
        frozenMidiTakeSourceBeat,
        isFrozenMidiTakeSource,
        isValidMidiProbabilitySeed,
        isValidMidiNoteExpression,
        projectFrozenMidiTakeWindow,
        resolveFrozenMidiControllerPasses,
        sanitizeMidiStoreState,
        selectMidiNotesForRecordingPass,
    } = await vi.importActual<typeof import('#/modules/MIDI/stores')>('#/modules/MIDI/stores');
    return {
        frozenMidiTakeOccurrenceOriginBeat,
        frozenMidiTakeRepeatAt,
        frozenMidiTakeRepeats,
        frozenMidiTakeSourceBeat,
        isFrozenMidiTakeSource,
        isValidMidiProbabilitySeed,
        isValidMidiNoteExpression,
        projectFrozenMidiTakeWindow,
        resolveFrozenMidiControllerPasses,
        sanitizeMidiStoreState,
        selectMidiNotesForRecordingPass,
        midiStore: {
            get value() {
                return mocks.midiStoreValue.value;
            },
        },
    };
});
vi.mock('../../../stores/inlineMidiNotePreviewRef', () => ({
    inlineMidiNotePreviewRef: mocks.inlineMidiNotePreviewRef,
}));
vi.mock('../../../useCases/toggleTrackState/selectTrack', () => ({ selectTrack: mocks.selectTrack }));
vi.mock('../../../useCases/clip/addClip', () => ({ addClip: mocks.addClip }));
vi.mock('../../../useCases/clip/removeClip', () => ({ removeClip: mocks.removeClip }));
vi.mock('../../../useCases/clip/moveClip', () => ({ moveClip: mocks.moveClip }));
vi.mock('../../../useCases/buildTimelineRenderModel', () => ({
    buildTimelineRenderModel: mocks.buildTimelineRenderModel,
}));
vi.mock('../../../useCases/timelineInteractions/commitInlineAutomationPaint', () => ({
    commitInlineAutomationPaint: mocks.commitInlineAutomationPaint,
}));
vi.mock('../../../useCases/timelineInteractions/commitInlineMidiNoteMove', () => ({
    commitInlineMidiNoteMove: mocks.commitInlineMidiNoteMove,
}));
vi.mock('../../../useCases/timelineInteractions/getTrackAtY', () => ({ getTrackAtY: mocks.getTrackAtY }));
vi.mock('../../helpers/timelineMouse', () => ({
    canvasXToBeat: mocks.canvasXToBeat,
    getContentY: mocks.getContentY,
}));
vi.mock('../../helpers/timelineTools', () => ({
    handleCutTool: mocks.handleCutTool,
    handleDrawTool: mocks.handleDrawTool,
    handleAutomationTool: mocks.handleAutomationTool,
    tryPaintSubLane: mocks.tryPaintSubLane,
    paintAutoDragPoint: mocks.paintAutoDragPoint,
}));
vi.mock('../../../useCases/clip/acceptGhostClip', () => ({ acceptGhostClip: mocks.acceptGhostClip }));
vi.mock('../../../useCases/clipEditing/toggleInlineEditing', () => ({
    toggleInlineEditing: mocks.toggleInlineEditing,
}));
vi.mock('../../../useCases/clip/duplicateClipCore', () => ({ duplicateClipCore: mocks.duplicateClipCore }));
vi.mock('../../../useCases/clipEditing/slipClipContent', () => ({ slipClipContent: mocks.slipClipContent }));
vi.mock('../../../useCases/rippleInsert/planRippleInsert', () => ({ planRippleInsert: mocks.planRippleInsert }));
vi.mock('../../../useCases/rippleInsert/rippleInsertClip', () => ({
    rippleInsertClip: mocks.rippleInsertClip,
}));
vi.mock('../../../useCases/rippleInsert/undoRippleInsertClip', () => ({
    undoRippleInsertClip: mocks.undoRippleInsertClip,
}));
vi.mock('../../../useCases/rippleMove/planRippleMove', () => ({ planRippleMove: mocks.planRippleMove }));
vi.mock('../../../useCases/rippleMove/rippleMoveClip', () => ({ rippleMoveClip: mocks.rippleMoveClip }));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../../useCases/setTrackState', () => ({ setTrackState: mocks.setTrackState }));
vi.mock('../../../useCases/timelineInteractions/snapToGridOrClips', () => ({
    snapToGridOrClips: mocks.snapToGridOrClips,
}));
vi.mock('../../../useCases/timelineInteractions/snapToZeroCrossingBeat', () => ({
    snapToZeroCrossing: mocks.snapToZeroCrossing,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

describe('useTimelineInteractions', () => {
    let canvas: HTMLCanvasElement;
    let canvasRef: { current: HTMLCanvasElement | null };
    const workspaceEventBus = {
        emit: vi.fn().mockResolvedValue(undefined),
        on: vi.fn(() => () => {}),
    } satisfies Parameters<typeof setWorkspaceEventBus>[0];

    beforeEach(() => {
        vi.clearAllMocks();
        setWorkspaceEventBus(workspaceEventBus);
        loopStationCapturePort.configure({ isRecordingEngaged: () => false });
        canvas = document.createElement('canvas');
        vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 1000, height: 500 } as any);
        canvasRef = { current: canvas };
        mocks.buildTimelineRenderModel.mockReturnValue({ tracks: [], tempo: 120 });
        mocks.hitTestClip.mockReturnValue(null);
        mocks.beginClipDrag.mockReturnValue(undefined);
        mocks.hitTestClipEdge.mockReturnValue(null);
        mocks.workspaceStoreValue.value = { activeTool: 'select', selectedClipIds: [], automationVisibility: 'hidden' };
        mocks.timelineViewStoreValue.value = { scrollY: 0, pixelsPerBeat: 100, scrollX: 0 };
        mocks.collaborationStoreValue.value = { isEnabled: false };
        mocks.trackStoreValue.value = { tracks: [] };
        mocks.midiStoreValue.value = { notesByClipId: {} };
        mocks.inlineMidiNotePreviewRef.current = null;
        mocks.clipSelectionStoreValue.value = { selectedClipId: null, selectedClipIds: [], marqueeSelection: null };
        clipDragPreviewRef.current = null;
    });

    it('selects a clip on mouse down', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 50, clientY: 50 } as any);
        });

        expect(mocks.selectTrack).toHaveBeenCalledWith('t1');
        expect(mocks.selectClipWithFocus).toHaveBeenCalledWith('c1');
    });

    it('clears selection and starts rubber band when clicking empty space', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        mocks.hitTestClip.mockReturnValue(null);
        mocks.hitTestTrack.mockReturnValue('t1');

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 10, clientY: 10 } as any);
        });

        expect(mocks.clearClipSelection).toHaveBeenCalled();
        expect(mocks.selectTrack).toHaveBeenCalledWith('t1');
        expect(mocks.setPlayheadFromClick).toHaveBeenCalledWith(10);
    });

    it.each(['pointerenter', 'pointerdown', 'dragenter'])(
        'reads where the canvas stands anew at %s, since it can move without a resize or a scroll',
        (arrival) => {
            const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
            const press = () => {
                act(() => {
                    result.current.handleMouseDown({ button: 0, clientX: 10, clientY: 40 } as any);
                });
                return mocks.hitTestTrack.mock.lastCall;
            };
            expect(press()).toEqual([40]);

            vi.mocked(canvas.getBoundingClientRect).mockReturnValue({
                left: 0,
                top: 11,
                width: 1000,
                height: 500,
            } as any);
            canvas.dispatchEvent(new Event(arrival));

            expect(press()).toEqual([29]);
        }
    );

    it('opens context menu on right click', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });

        const mockEvent = {
            preventDefault: vi.fn(),
            clientX: 100,
            clientY: 200,
            button: 2, // Right click
        };

        act(() => {
            result.current.handleContextMenu(mockEvent as any);
        });

        expect(result.current.contextMenu).toMatchObject({
            kind: 'clip',
            clipId: 'c1',
            x: 100,
            y: 200,
        });
    });

    it('handles rubber band dragging', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        // Start rubber band
        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 10, clientY: 10 } as any);
        });

        // Move mouse
        act(() => {
            result.current.handleMouseMove({ clientX: 50, clientY: 50 } as any);
        });

        expect(result.current.rubberBand).toEqual({
            start: { beat: 0.1, contentY: 10 },
            end: { x: 50, y: 50 },
        });
    });

    it('previews an inline MIDI note drag and commits once on mouse up', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
        mocks.hitTestClip.mockReturnValue({
            clipId: 'clip-1',
            trackId: 'track-1',
            noteId: 'note-1',
            noteHeight: 10,
        });
        mocks.midiStoreValue.value = {
            notesByClipId: {
                'clip-1': [{ id: 'note-1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }],
            },
        };

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 100, clientY: 100 } as any);
            result.current.handleMouseMove({ clientX: 250, clientY: 80 } as any);
        });

        expect(mocks.inlineMidiNotePreviewRef.current).toEqual({
            clipId: 'clip-1',
            noteId: 'note-1',
            pitch: 62,
            startBeat: 2.5,
        });

        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 250, clientY: 80 } as any);
        });

        expect(mocks.inlineMidiNotePreviewRef.current).toBeNull();
        expect(mocks.commitInlineMidiNoteMove).toHaveBeenCalledTimes(1);
        expect(mocks.commitInlineMidiNoteMove).toHaveBeenCalledWith({
            clipId: 'clip-1',
            noteId: 'note-1',
            pitch: 62,
            startBeat: 2.5,
        });
    });

    it('stages visible automation paint and commits it on mouse up', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
        const draft = {
            laneId: 'lane-1',
            trackId: 'track-1',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [{ beat: 1, value: 0.5, curve: 'linear', tension: 0 }],
        };
        mocks.workspaceStoreValue.value = {
            activeTool: 'select',
            selectedClipIds: [],
            automationVisibility: 'overlay',
        };
        mocks.tryPaintSubLane.mockImplementation((_, __, ref) => {
            ref.current = draft;
            return true;
        });

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 100, clientY: 100 } as any);
            result.current.handleMouseUp({ button: 0, clientX: 100, clientY: 100 } as any);
        });

        expect(mocks.commitInlineAutomationPaint).toHaveBeenCalledTimes(1);
        expect(mocks.commitInlineAutomationPaint).toHaveBeenCalledWith(draft);
    });

    const trimCases = [
        {
            name: 'trim start',
            mode: 'trim-start',
            edge: 'left',
            // Release back at the grab point: previewed start 0 == original 0.
            unmovedReleaseClientX: 0,
            expectedAction: { type: 'trimClipStart', payload: { clipId: 'clip-1', newStartBeat: 2 } },
        },
        {
            name: 'trim end',
            mode: 'stretch',
            edge: 'right',
            // Release at the original end (x=400 → beat 4): the 0.25 minimum keeps
            // x=0 a real move, so only the true no-op position proves the guard.
            unmovedReleaseClientX: 400,
            expectedAction: { type: 'trimClipEnd', payload: { clipId: 'clip-1', newEndBeat: 2 } },
        },
    ] as const;

    const commitTrimPreview = ({
        mode,
        edge,
        releaseClientX = 200,
    }: {
        mode: (typeof trimCases)[number]['mode'];
        edge: (typeof trimCases)[number]['edge'];
        releaseClientX?: number;
    }) => {
        mocks.trackStoreValue.value = {
            tracks: [{ id: 'track-1', clips: [{ id: 'clip-1', startBeat: 0, endBeat: 4 }] }],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'clip-1', trackId: 'track-1' });
        mocks.hitTestClipEdge.mockReturnValue({ edge });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'clip-1',
            sourceTrackId: 'track-1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: releaseClientX, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: releaseClientX, clientY: 20 } as any);
        });
    };

    it.each(trimCases)(
        '$name dispatches the registered trim action with the previewed beat',
        ({ mode, edge, expectedAction }) => {
            commitTrimPreview({ mode, edge });

            expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith(expectedAction);
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        }
    );

    it.each(trimCases)(
        '$name dispatches nothing when the trim gesture releases without movement',
        ({ mode, edge, unmovedReleaseClientX }) => {
            commitTrimPreview({ mode, edge, releaseClientX: unmovedReleaseClientX });

            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
            expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
        }
    );

    // The trim-start commit (trimClipStart) advances the content offsets by the
    // same delta it applies to startBeat. The preview must carry exactly that
    // so the drawn notes/waveform stay at their post-commit timeline positions
    // under the moving edge instead of sliding with it (#4989).
    const trimOffsetCases = [
        {
            name: 'midi clip',
            clip: {
                id: 'clip-1',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 0,
                endBeat: 4,
                audioOffsetBeats: 0.5,
                midiOffsetBeats: 1.25,
            },
            expectedOffsets: { audioOffsetBeats: 2.5, midiOffsetBeats: 3.25 },
            expectedSource: {},
        },
        {
            name: 'audio clip',
            clip: { id: 'clip-1', trackId: 'track-1', type: 'audio', startBeat: 0, endBeat: 4, audioOffsetBeats: 0.5 },
            expectedOffsets: { audioOffsetBeats: 2.5, midiOffsetBeats: undefined },
            // The original 0.5-beat offset is .25s; the two-beat trim consumes 1s.
            expectedSource: { audioOffsetSeconds: 1.25, audioUnwrappedOffsetSeconds: 1.25 },
        },
    ];

    it.each(trimOffsetCases)(
        'trim start preview draws a $name at its post-commit content offset',
        ({ clip, expectedOffsets, expectedSource }) => {
            mocks.trackStoreValue.value = { tracks: [{ id: 'track-1', clips: [clip] }] };
            mocks.hitTestClip.mockReturnValue({ clipId: 'clip-1', trackId: 'track-1' });
            mocks.hitTestClipEdge.mockReturnValue({ edge: 'left' });
            mocks.beginClipDrag.mockReturnValue({
                clipId: 'clip-1',
                sourceTrackId: 'track-1',
                startBeat: 0,
                endBeat: 4,
                offsetBeat: 0,
                mode: 'trim-start',
            });
            const { result } = renderHook(() => useTimelineInteractions(canvasRef));

            act(() => {
                result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
            });
            act(() => {
                result.current.handleMouseMove({ clientX: 200, clientY: 20 } as any);
            });

            // clientX 200 at 100 px/beat previews start 2: a +2 delta, so the
            // commit advances both offsets by 2 — the preview must show the
            // advanced offsets together with the moved start.
            expect(clipDragPreviewRef.current?.positions.get('clip-1')).toEqual({
                trackId: 'track-1',
                startBeat: 2,
                endBeat: 4,
                audioOffsetBeats: expectedOffsets.audioOffsetBeats,
                ...expectedSource,
                midiOffsetBeats: expectedOffsets.midiOffsetBeats,
            });
        }
    );

    describe('trim-start preview loop anchoring (#9343)', () => {
        const dragLeftEdge = (
            clip: Record<string, unknown>,
            notes: Array<{ id: string; pitch: number; startBeat: number; duration: number; velocity: number }>,
            targetBeats: number[]
        ) => {
            const clipId = clip.id as string;
            const startBeat = clip.startBeat as number;
            const endBeat = clip.endBeat as number;
            mocks.trackStoreValue.value = { tracks: [{ id: 'track-1', clips: [clip] }] };
            mocks.midiStoreValue.value = { notesByClipId: { [clipId]: notes } };
            mocks.hitTestClip.mockReturnValue({ clipId, trackId: 'track-1' });
            mocks.hitTestClipEdge.mockReturnValue({ edge: 'left' });
            mocks.beginClipDrag.mockReturnValue({
                clipId,
                sourceTrackId: 'track-1',
                startBeat,
                endBeat,
                offsetBeat: 0,
                mode: 'trim-start',
            });
            const { result } = renderHook(() => useTimelineInteractions(canvasRef));
            act(() => {
                result.current.handleMouseDown({ button: 0, clientX: startBeat * 100, clientY: 20 } as any);
            });
            return targetBeats.map((beat) => {
                act(() => {
                    result.current.handleMouseMove({ clientX: beat * 100, clientY: 20 } as any);
                });
                return clipDragPreviewRef.current?.positions.get(clipId);
            });
        };

        const collectDrawnNotes = (
            previewClip: {
                startBeat: number;
                endBeat: number;
                loopEnabled?: boolean;
                loopLength?: number;
                loopOriginBeat?: number;
                midiOffsetBeats?: number;
                midiNotes: Array<{ id: string; pitch: number; startBeat: number; duration: number }>;
            },
            ppb = 50
        ) => {
            const frame = {
                x: previewClip.startBeat * ppb,
                width: (previewClip.endBeat - previewClip.startBeat) * ppb,
                contentTop: 2,
                contentHeight: 76,
            };
            const window = resolveMidiPitchWindow(previewClip.midiNotes, true, frame.contentHeight);
            const rects: Array<{ id: string; start: number; width: number }> = [];
            forEachMidiNoteRect(previewClip, frame, window, { inline: true }, (note, { x, width }) => {
                rects.push({ id: note.id, start: x / ppb, width: width / ppb });
            });
            return rects.sort((a, b) => a.start - b.start);
        };

        it('mints loopOriginBeat during an unanchored looped MIDI trim-start drag so out-of-loop notes stay hidden and seams align', () => {
            const clip = {
                id: 'clip-9343',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 0,
                endBeat: 16,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 0,
            };
            const notes = [
                { id: 'n0', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 },
                { id: 'n4', pitch: 62, startBeat: 4, duration: 0.25, velocity: 100 },
                { id: 'n4eps', pitch: 64, startBeat: 4.0001, duration: 0.25, velocity: 100 },
                { id: 'n4half', pitch: 65, startBeat: 4.5, duration: 0.25, velocity: 100 },
                { id: 'n8', pitch: 67, startBeat: 8, duration: 0.25, velocity: 100 },
            ];

            const [pos] = dragLeftEdge(clip, notes, [9]);

            expect(pos).toMatchObject({ startBeat: 9, midiOffsetBeats: 9, loopOriginBeat: 0 });
            const merged = { ...clip, ...pos!, midiNotes: notes };
            expect(collectDrawnNotes(merged)).toEqual([{ id: 'n0', start: 12, width: 0.25 }]);

            const expansion = projectClipLoopExpansion({
                clipDurationBeats: merged.endBeat - merged.startBeat,
                configuredLoopLengthBeats: merged.loopLength,
                loopEnabled: merged.loopEnabled,
            });
            const grid = resolveClipLoopPassGrid({
                startBeat: merged.startBeat,
                endBeat: merged.endBeat,
                loopOriginBeat: merged.loopOriginBeat,
                loopEnabled: merged.loopEnabled,
                loopLengthBeats: expansion.loopLengthBeats,
                iterationCount: expansion.iterationCount,
            });
            expect(grid.firstPassStartBeat).toBe(8);
        });

        it('mints startBeat - phase when an unanchored looped MIDI clip has a positive offset and notes before that offset', () => {
            const clip = {
                id: 'clip-pre-offset',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 8,
                endBeat: 16,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 3,
            };
            const notes = [
                { id: 'n0', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 },
                { id: 'n1', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100 },
                { id: 'n2', pitch: 62, startBeat: 2, duration: 0.25, velocity: 100 },
                { id: 'n3', pitch: 63, startBeat: 3, duration: 0.25, velocity: 100 },
            ];

            const [pos] = dragLeftEdge(clip, notes, [9]);

            expect(pos).toMatchObject({ startBeat: 9, midiOffsetBeats: 4, loopOriginBeat: 5 });
            const drawn = collectDrawnNotes({ ...clip, ...pos!, midiNotes: notes });
            expect(drawn.map((rect) => [rect.id, rect.start])).toEqual([
                ['n0', 9],
                ['n1', 10],
                ['n2', 11],
                ['n3', 12],
                ['n0', 13],
                ['n1', 14],
                ['n2', 15],
            ]);
        });

        it('previews the loopOriginBeat a right drag and a leftward reveal mint for an unanchored looped MIDI clip', () => {
            const clip = {
                id: 'clip-back-left',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 4,
                endBeat: 16,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 0,
            };

            const [rightPos, leftPos] = dragLeftEdge(clip, [], [9, 2]);

            expect(rightPos?.loopOriginBeat).toBe(4);
            expect(leftPos).toMatchObject({ startBeat: 2, loopOriginBeat: 4 });
        });

        it('preserves an already-anchored looped MIDI clip loopOriginBeat during trim-start drag', () => {
            const clip = {
                id: 'clip-anchored',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 0,
                endBeat: 16,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                midiOffsetBeats: 0,
            };

            const [pos] = dragLeftEdge(clip, [], [9]);

            expect(pos).toMatchObject({ startBeat: 9, midiOffsetBeats: 9, loopOriginBeat: 0 });
        });

        it('splits a sustained note at the anchored seam (12) instead of the unanchored seam (13) during preview', () => {
            const clip = {
                id: 'clip-sustain',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 0,
                endBeat: 16,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 0,
            };
            const notes = [{ id: 'sustain', pitch: 60, startBeat: 0, duration: 1.5, velocity: 100 }];

            const [pos] = dragLeftEdge(clip, notes, [9]);

            expect(pos).toMatchObject({ startBeat: 9, midiOffsetBeats: 9, loopOriginBeat: 0 });
            expect(collectDrawnNotes({ ...clip, ...pos!, midiNotes: notes })).toEqual([
                { id: 'sustain', start: 9, width: 0.5 },
                { id: 'sustain', start: 12, width: 1.5 },
            ]);
        });

        it('leaves loopOriginBeat absent on a zero-delta trim-start preview matching mouse-up commit skip', () => {
            const clip = {
                id: 'clip-zero-delta',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 8,
                endBeat: 16,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 3,
            };
            const notes = [
                { id: 'n0', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 },
                { id: 'n1', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100 },
                { id: 'n2', pitch: 62, startBeat: 2, duration: 0.25, velocity: 100 },
                { id: 'n3', pitch: 63, startBeat: 3, duration: 0.25, velocity: 100 },
            ];

            const [pos] = dragLeftEdge(clip, notes, [8]);

            expect(pos).toBeDefined();
            expect(Object.hasOwn(pos!, 'loopOriginBeat')).toBe(false);
            const expansion = projectClipLoopExpansion({
                clipDurationBeats: pos!.endBeat - pos!.startBeat,
                configuredLoopLengthBeats: pos!.loopLength,
                loopEnabled: clip.loopEnabled,
            });
            const grid = resolveClipLoopPassGrid({
                startBeat: pos!.startBeat,
                endBeat: pos!.endBeat,
                loopOriginBeat: pos!.loopOriginBeat,
                loopEnabled: clip.loopEnabled,
                loopLengthBeats: expansion.loopLengthBeats,
                iterationCount: expansion.iterationCount,
            });
            expect(grid.firstPassStartBeat).toBe(8);
        });

        it('leaves the preview position unchanged when planStartTrim refuses a MIDI clip with non-finite offset', () => {
            const clip = {
                id: 'clip-non-finite',
                trackId: 'track-1',
                type: 'midi',
                startBeat: 0,
                endBeat: 16,
                loopEnabled: true,
                loopLength: 4,
                audioOffsetBeats: Number.POSITIVE_INFINITY,
                midiOffsetBeats: 0,
            };

            const [pos] = dragLeftEdge(clip, [], [4]);

            expect(pos).toMatchObject({ startBeat: 0, endBeat: 16 });
        });
    });

    it('slip preview on an anchored looped MIDI clip rotates both midiOffsetBeats and loopOriginBeat', () => {
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 'track-1',
                    clips: [
                        {
                            id: 'clip-1',
                            trackId: 'track-1',
                            type: 'midi',
                            startBeat: 8,
                            endBeat: 16,
                            loopEnabled: true,
                            loopLength: 4,
                            loopOriginBeat: 8,
                            midiOffsetBeats: 0,
                        },
                    ],
                },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'clip-1', trackId: 'track-1' });
        mocks.hitTestClipEdge.mockReturnValue({ edge: 'body' });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef));

        act(() => {
            result.current.handleMouseDown({
                button: 0,
                ctrlKey: true,
                shiftKey: true,
                clientX: 800,
                clientY: 20,
            } as any);
        });
        act(() => {
            // Drag left by 100px (1 beat at 100 px/beat) -> offset -1 -> wrapped 3, loopOriginBeat 5.
            result.current.handleMouseMove({ clientX: 700, clientY: 20 } as any);
        });

        expect(clipDragPreviewRef.current?.positions.get('clip-1')).toMatchObject({
            midiOffsetBeats: 3,
            loopOriginBeat: 5,
        });
    });

    it('slip preview on an unanchored looped MIDI clip omits loopOriginBeat and isolates audio slips', () => {
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 'track-1',
                    clips: [
                        {
                            id: 'clip-u',
                            trackId: 'track-1',
                            type: 'midi',
                            startBeat: 8,
                            endBeat: 16,
                            loopEnabled: true,
                            loopLength: 4,
                            midiOffsetBeats: 0,
                        },
                        {
                            id: 'clip-a',
                            trackId: 'track-1',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 8,
                            audioOffsetBeats: 1,
                        },
                    ],
                },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'clip-u', trackId: 'track-1' });
        mocks.hitTestClipEdge.mockReturnValue({ edge: 'body' });
        const { result, unmount } = renderHook(() => useTimelineInteractions(canvasRef));

        act(() => {
            result.current.handleMouseDown({
                button: 0,
                ctrlKey: true,
                shiftKey: true,
                clientX: 800,
                clientY: 20,
            } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 700, clientY: 20 } as any);
        });

        const readPreviewPosition = (clipId: string) => clipDragPreviewRef.current?.positions.get(clipId);
        const midiPos = readPreviewPosition('clip-u');
        expect(midiPos?.midiOffsetBeats).toBe(3);
        if (!midiPos) {
            throw new Error('Expected MIDI slip preview');
        }
        expect(Object.hasOwn(midiPos, 'loopOriginBeat')).toBe(false);
        unmount();

        clipDragPreviewRef.current = null;
        mocks.hitTestClip.mockReturnValue({ clipId: 'clip-a', trackId: 'track-1' });
        const audioHook = renderHook(() => useTimelineInteractions(canvasRef));
        act(() => {
            audioHook.result.current.handleMouseDown({
                button: 0,
                ctrlKey: true,
                shiftKey: true,
                clientX: 200,
                clientY: 20,
            } as any);
        });
        act(() => {
            audioHook.result.current.handleMouseMove({ clientX: 300, clientY: 20 } as any);
        });
        const audioPos = readPreviewPosition('clip-a');
        expect(audioPos?.audioSlipOffsetBeats).toBe(2);
        if (!audioPos) {
            throw new Error('Expected audio slip preview');
        }
        expect(Object.hasOwn(audioPos, 'loopOriginBeat')).toBe(false);
    });

    const pointer = (pointerId: number, clientX: number, clientY: number) =>
        ({ pointerId, clientX, clientY, nativeEvent: { clientX, clientY } }) as any;

    it('applies a proportional pinch-zoom step (not a fixed ±2)', () => {
        // finding #81/#17: the pointer pinch must scale with the spread delta to
        // match the Ctrl+wheel / gesture feel, instead of a flat ±2 ppb jump.
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handlePointerDown(pointer(1, 0, 0));
            result.current.handlePointerDown(pointer(2, 100, 0)); // 100px apart
        });
        // Spread grows by 50px (pointer 2 moves 100 → 150).
        act(() => {
            result.current.handlePointerMove(pointer(2, 150, 0));
        });

        // 50px delta * 0.02 = +1.0 ppb — proportional, and distinct from the old ±2.
        expect(mocks.zoomTimeline).toHaveBeenCalledTimes(1);
        expect(mocks.zoomTimeline).toHaveBeenCalledWith(1);
    });

    it('ignores a 3rd pointer so it cannot pollute the pinch distance (finding #60)', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handlePointerDown(pointer(1, 0, 0));
            result.current.handlePointerDown(pointer(2, 100, 0));
            result.current.handlePointerDown(pointer(3, 999, 999)); // 3rd contact — ignored
        });

        // Moving the (untracked) 3rd pointer must not trigger a zoom: it isn't in
        // the 2-pointer map, so there is no prior position to diff against.
        act(() => {
            result.current.handlePointerMove(pointer(3, 0, 0));
        });
        expect(mocks.zoomTimeline).not.toHaveBeenCalled();

        // The genuine two-pointer pinch still works: pointer 2 spreads by 100px.
        act(() => {
            result.current.handlePointerMove(pointer(2, 200, 0));
        });
        expect(mocks.zoomTimeline).toHaveBeenCalledTimes(1);
        expect(mocks.zoomTimeline).toHaveBeenCalledWith(2); // 100px * 0.02
    });

    it('dispatches to the cut tool when the active tool is cut', () => {
        mocks.workspaceStoreValue.value = { activeTool: 'cut', selectedClipIds: [], automationVisibility: 'hidden' };
        mocks.snapToGrid.mockReturnValue(7);
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 50, clientY: 50 } as any);
        });

        expect(mocks.handleCutTool).toHaveBeenCalledWith(50, 50, 7);
        expect(mocks.hitTestClip).not.toHaveBeenCalled();
    });

    it('dispatches to the draw tool when the active tool is draw', () => {
        mocks.workspaceStoreValue.value = { activeTool: 'draw', selectedClipIds: [], automationVisibility: 'hidden' };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 30, clientY: 30 } as any);
        });

        expect(mocks.handleDrawTool).toHaveBeenCalledWith(30, 30, 0.3, expect.any(Object));
    });

    it('skips the automation tool paint when the lane is hidden', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'automation',
            selectedClipIds: [],
            automationVisibility: 'hidden',
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 30, clientY: 30 } as any);
        });

        expect(mocks.handleAutomationTool).not.toHaveBeenCalled();
    });

    it('does not fall back to a clip-row gain lane when inline automation misses', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'automation',
            selectedClipIds: [],
            automationVisibility: 'overlay',
        };
        // The pointer is over a clip row, so no visible automation lane was hit.
        mocks.tryPaintSubLane.mockReturnValue(false);
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 30, clientY: 30 } as any);
        });

        expect(mocks.tryPaintSubLane).toHaveBeenCalledWith(30, 30, expect.any(Object));
        expect(mocks.handleAutomationTool).not.toHaveBeenCalled();
        expect(mocks.commitInlineAutomationPaint).not.toHaveBeenCalled();
    });

    it('returns the tool-specific cursor for each active tool', () => {
        const { result, rerender } = renderHook(() => useTimelineInteractions(canvasRef as any));
        const cases: Array<[string, string]> = [
            ['cut', 'crosshair'],
            ['draw', 'cell'],
            ['automation', 'crosshair'],
            ['stretch', 'ew-resize'],
            ['marquee', 'default'],
            ['select', 'default'],
        ];
        for (const [tool, expected] of cases) {
            mocks.workspaceStoreValue.value = {
                activeTool: tool,
                selectedClipIds: [],
                automationVisibility: 'hidden',
            };
            rerender();
            expect(result.current.getCursor()).toBe(expected);
        }
    });

    it('ignores a non-primary mouse button on mouse down', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 2, clientX: 50, clientY: 50 } as any);
        });

        expect(mocks.hitTestClip).not.toHaveBeenCalled();
        expect(mocks.selectTrack).not.toHaveBeenCalled();
    });

    it('opens an empty-space context menu when no clip is hit', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
        mocks.hitTestClip.mockReturnValue(null);
        mocks.hitTestTrack.mockReturnValue('t-empty');

        act(() => {
            result.current.handleContextMenu({
                preventDefault: vi.fn(),
                clientX: 80,
                clientY: 90,
            } as any);
        });

        expect(result.current.contextMenu).toMatchObject({
            kind: 'empty',
            trackId: 't-empty',
            beat: 0,
            x: 80,
            y: 90,
        });
    });

    it('accepts a ghost clip on click instead of selecting it', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'ghost-1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'ghost-1', startBeat: 0, endBeat: 2, isGhost: true }] }],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 50, clientY: 50 } as any);
        });

        expect(mocks.acceptGhostClip).toHaveBeenCalledWith('ghost-1');
        expect(mocks.selectClipWithFocus).not.toHaveBeenCalled();
    });

    it('toggles a clip into the selection on shift+click', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 50, clientY: 50, shiftKey: true } as any);
        });

        expect(mocks.toggleClipInSelection).toHaveBeenCalledWith('c1');
        expect(mocks.selectClipWithFocus).not.toHaveBeenCalled();
    });

    it('toggles inline editing on a midi clip double click', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'midi', startBeat: 0, endBeat: 2 }] }],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleDoubleClick({ clientX: 50, clientY: 50 } as any);
        });

        expect(mocks.toggleInlineEditing).toHaveBeenCalledWith('c1');
    });

    it('requests the bottom dock editor when an already selected midi clip is double clicked', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'midi', startBeat: 0, endBeat: 2 }] }],
        };
        mocks.clipSelectionStoreValue.value = {
            selectedClipId: 'c1',
            selectedClipIds: ['c1'],
            marqueeSelection: null,
        };
        mocks.workspaceStoreValue.value = {
            activeTool: 'select',
            selectedClipIds: ['c1'],
            automationVisibility: 'hidden',
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleDoubleClick({ clientX: 50, clientY: 50 } as any);
        });

        expect(mocks.toggleInlineEditing).toHaveBeenCalledWith('c1');
        expect(workspaceEventBus.emit).toHaveBeenCalledExactlyOnceWith('bottomDock.showEditor', undefined);
    });

    it('selects the midi clip a double click opens so its editor shows that clip', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'midi', startBeat: 0, endBeat: 2 }] }],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleDoubleClick({ clientX: 50, clientY: 50 } as any);
        });

        expect.soft(mocks.selectTrack).toHaveBeenCalledWith('t1');
        expect.soft(mocks.selectClip).toHaveBeenCalledWith('c1');
        expect(mocks.toggleInlineEditing).toHaveBeenCalledWith('c1');
        expect(workspaceEventBus.emit).toHaveBeenCalledExactlyOnceWith('bottomDock.showEditor', undefined);
    });

    it('opens an existing midi clip on a draw-mode double-click without dispatching a clip draw', () => {
        mocks.workspaceStoreValue.value = { activeTool: 'draw', selectedClipIds: [], automationVisibility: 'hidden' };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'midi', startBeat: 0, endBeat: 16 }] }],
        };
        // The fixed draw tool leaves the clip-draw ref untouched on an existing clip.
        mocks.handleDrawTool.mockReturnValueOnce(true).mockReturnValueOnce(true);
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 400, clientY: 50 } as any);
            result.current.handleMouseUp({ button: 0, clientX: 400, clientY: 50 } as any);
            result.current.handleMouseDown({ button: 0, clientX: 400, clientY: 50 } as any);
            result.current.handleMouseUp({ button: 0, clientX: 400, clientY: 50 } as any);
            result.current.handleDoubleClick({ clientX: 400, clientY: 50 } as any);
        });

        expect(mocks.handleDrawTool).toHaveBeenCalledTimes(2);
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.toggleInlineEditing).toHaveBeenCalledOnce();
        expect(mocks.toggleInlineEditing).toHaveBeenCalledWith('c1');
    });

    it('opens the clip editor on an audio clip double click', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 2 }] }],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleDoubleClick({ clientX: 50, clientY: 50 } as any);
        });

        expect(mocks.selectClip).toHaveBeenCalledWith('c1');
        expect(mocks.setWorkspaceMode).toHaveBeenCalledWith('clip');
    });

    it('draws a clip via the draw tool by dispatching drawClip with ripple off', () => {
        mocks.workspaceStoreValue.value = { activeTool: 'draw', selectedClipIds: [], automationVisibility: 'hidden' };
        mocks.handleDrawTool.mockImplementation((_x, _y, _beat, ref) => {
            ref.current = { trackId: 't1', startBeat: 2, clipType: 'audio' };
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 200, clientY: 50 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 500, clientY: 50 } as any);
        });

        // startBeat 2, endBeat ceil(5.0)=5 → length max(1, 3) = 3. The gesture
        // dispatches and never writes or records history itself; the handler
        // owns the addClip write and the undo entry.
        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'drawClip',
            payload: {
                trackId: 't1',
                startBeat: 2,
                endBeat: 5,
                name: 'Clip 2',
                type: 'audio',
                ripple: false,
            },
        });
        expect(mocks.addClip).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('dispatches drawClip with ripple on so the handler ripple-inserts', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'draw',
            selectedClipIds: [],
            automationVisibility: 'hidden',
            rippleEditing: true,
        };
        mocks.handleDrawTool.mockImplementation((_x, _y, _beat, ref) => {
            ref.current = { trackId: 't1', startBeat: 2, clipType: 'midi' };
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 200, clientY: 50 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 500, clientY: 50 } as any);
        });

        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'drawClip',
            payload: {
                trackId: 't1',
                startBeat: 2,
                endBeat: 5,
                name: 'Clip 2',
                type: 'midi',
                ripple: true,
            },
        });
        // Planning, shifting, and history belong to the handler now.
        expect(mocks.planRippleInsert).not.toHaveBeenCalled();
        expect(mocks.rippleInsertClip).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('passes ripple on even when the shift set turns out empty — the handler degrades to a plain draw', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'draw',
            selectedClipIds: [],
            automationVisibility: 'hidden',
            rippleEditing: true,
        };
        mocks.handleDrawTool.mockImplementation((_x, _y, _beat, ref) => {
            ref.current = { trackId: 't1', startBeat: 2, clipType: 'audio' };
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 200, clientY: 50 } as any);
            result.current.handleMouseUp({ button: 0, clientX: 500, clientY: 50 } as any);
        });

        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'drawClip',
                payload: expect.objectContaining({ ripple: true }),
            })
        );
        expect(mocks.rippleInsertClip).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('dispatches drawClip exactly once and never writes from the gesture', () => {
        mocks.workspaceStoreValue.value = { activeTool: 'draw', selectedClipIds: [], automationVisibility: 'hidden' };
        mocks.handleDrawTool.mockImplementation((_x, _y, _beat, ref) => {
            ref.current = { trackId: 't1', startBeat: 2, clipType: 'audio' };
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 200, clientY: 50 } as any);
            result.current.handleMouseUp({ button: 0, clientX: 500, clientY: 50 } as any);
        });

        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.addClip).not.toHaveBeenCalled();
        expect(mocks.removeClip).not.toHaveBeenCalled();
    });

    it('slip-edits clip content on Ctrl+Shift+drag and dispatches slipClipContent', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 4, audioOffsetBeats: 0 }],
                },
            ],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({
                button: 0,
                clientX: 100,
                clientY: 50,
                ctrlKey: true,
                shiftKey: true,
            } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 250, clientY: 50 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 250, clientY: 50 } as any);
        });

        // 150px / 100ppb = 1.5 beats delta → new offset 1.5, dispatched to the
        // registered action; the gesture never writes or records history itself.
        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'slipClipContent',
            payload: { clipId: 'c1', clipType: 'audio', offset: 1.5 },
        });
        expect(mocks.slipClipContent).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('seeds canonical audio slip from U under the current tempo, with matching preview and zero-motion release', () => {
        const oldTransport = transportStore.value;
        const oldMap = tempoMapStore.value;
        transportStore.set({ ...defaultTransportState, tempo: 60 });
        tempoMapStore.set({ changes: [] });
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 4,
                            audioOffsetBeats: 99,
                            audioOffsetSeconds: 0,
                            audioUnwrappedOffsetSeconds: -0.25,
                        },
                    ],
                },
            ],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
        try {
            act(() =>
                result.current.handleMouseDown({
                    button: 0,
                    clientX: 100,
                    clientY: 50,
                    ctrlKey: true,
                    shiftKey: true,
                } as any)
            );
            act(() => result.current.handleMouseUp({ button: 0, clientX: 100, clientY: 50 } as any));
            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
            act(() =>
                result.current.handleMouseDown({
                    button: 0,
                    clientX: 100,
                    clientY: 50,
                    ctrlKey: true,
                    shiftKey: true,
                } as any)
            );
            act(() => result.current.handleMouseMove({ clientX: 120, clientY: 50 } as any));
            expect(clipDragPreviewRef.current?.positions.get('c1')).toMatchObject({
                startBeat: 0,
                endBeat: 4,
                audioSlipOffsetBeats: expect.closeTo(-0.05),
            });
            act(() => result.current.handleMouseUp({ button: 0, clientX: 120, clientY: 50 } as any));
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'slipClipContent',
                payload: { clipId: 'c1', clipType: 'audio', offset: expect.closeTo(-0.05) },
            });
        } finally {
            transportStore.set(oldTransport);
            tempoMapStore.set(oldMap);
        }
    });

    it('does not commit a slip when the drag delta is sub-threshold', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 4, audioOffsetBeats: 0 }],
                },
            ],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({
                button: 0,
                clientX: 100,
                clientY: 50,
                ctrlKey: true,
                shiftKey: true,
            } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 100, clientY: 50 } as any);
        });

        expect(mocks.slipClipContent).not.toHaveBeenCalled();
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('dispatches the registered moveClip action for a single-clip move', () => {
        mocks.trackStoreValue.value = {
            tracks: [
                { id: 't1', clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] },
                { id: 't2', clips: [] },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'move',
        });
        mocks.getTrackAtY.mockReturnValue({ index: 1 });
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [
                { id: 't1', height: 100, clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] },
                { id: 't2', height: 100, clips: [] },
            ],
            tempo: 120,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 300, clientY: 120 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 300, clientY: 120 } as any);
        });

        // Release at x=300 → beat 3: the dispatch carries the exact previewed
        // geometry, and the gesture itself neither writes nor records history.
        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'moveClip',
            payload: { clipId: 'c1', trackId: 't2', startBeat: 3 },
        });
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('dispatches nothing when a single-clip move releases without movement', () => {
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] }],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'move',
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 0, clientY: 20 } as any);
        });

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('commits a multi-clip move through the callback loop, not the registered action', () => {
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 0, endBeat: 4 },
                    ],
                },
                { id: 't2', clips: [] },
            ],
        };
        mocks.clipSelectionStoreValue.value = {
            selectedClipId: 'c1',
            selectedClipIds: ['c1', 'c2'],
            marqueeSelection: null,
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'move',
        });
        mocks.getTrackAtY.mockReturnValue({ index: 1 });
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    height: 100,
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 0, endBeat: 4 },
                    ],
                },
                { id: 't2', height: 100, clips: [] },
            ],
            tempo: 120,
        });
        // moveClip reports whether the write landed; history only follows a real mutation.
        mocks.moveClip.mockReturnValue(true);
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 300, clientY: 120 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 300, clientY: 120 } as any);
        });

        // One registered moveClips dispatch carries the whole group gesture;
        // the gesture writes nothing and pushes no history itself.
        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'moveClips',
            payload: {
                moves: [
                    { clipId: 'c1', trackId: 't2', startBeat: 3 },
                    { clipId: 'c2', trackId: 't2', startBeat: 3 },
                ],
                ripple: false,
            },
        });
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('commits an Alt+drag duplicate as per-clip duplicateClipAt dispatches sharing one groupId', () => {
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] }],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'duplicate',
        });
        mocks.getTrackAtY.mockReturnValue({ index: 0 });
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [{ id: 't1', height: 100, clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] }],
            tempo: 120,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20, altKey: true } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 300, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 300, clientY: 20 } as any);
        });

        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(
            {
                type: 'duplicateClipAt',
                payload: {
                    clipId: 'c1',
                    destinationTrackId: 't1',
                    startBeat: 3,
                    targetClipId: expect.any(String),
                },
            },
            { groupId: expect.any(String), groupLabel: 'Duplicate 1 clip' }
        );
        expect(mocks.duplicateClipCore).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });

    it('selects clips intersecting a finished rubber-band and clears the marquee', () => {
        mocks.hitTestClip.mockReturnValue(null);
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [{ id: 't1', height: 100, clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] }],
            tempo: 120,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 10 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 400, clientY: 50 } as any);
        });
        // The rubber-band state must be live before mouse-up consumes it.
        expect(result.current.rubberBand).toEqual({
            start: { beat: 0, contentY: 10 },
            end: { x: 400, y: 50 },
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 400, clientY: 50 } as any);
        });

        expect(mocks.setClipSelection).toHaveBeenCalledWith(['c1']);
        expect(mocks.setMarqueeSelection).toHaveBeenCalledWith(null);
    });

    it('uses marquee selection when the active tool is marquee', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'marquee',
            selectedClipIds: [],
            automationVisibility: 'hidden',
        };
        mocks.hitTestClip.mockReturnValue(null);
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [{ id: 't1', height: 100, clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] }],
            tempo: 120,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 10 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 400, clientY: 50 } as any);
        });
        expect(result.current.rubberBand).toEqual({
            start: { beat: 0, contentY: 10 },
            end: { x: 400, y: 50 },
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 400, clientY: 50 } as any);
        });

        expect(mocks.setMarqueeSelection).toHaveBeenCalledWith(expect.objectContaining({ trackIds: ['t1'] }));
    });

    it('clears the marquee on a plain click with the marquee tool', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'marquee',
            selectedClipIds: [],
            automationVisibility: 'hidden',
        };
        mocks.hitTestClip.mockReturnValue(null);
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 10, clientY: 10 } as any);
            result.current.handleMouseUp({ button: 0, clientX: 10, clientY: 10 } as any);
        });

        expect(mocks.setMarqueeSelection).toHaveBeenCalledWith(null);
    });

    it('tracks a single pointer move when no pinch is active', () => {
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handlePointerDown(pointer(1, 10, 10));
        });
        // A single-pointer move (size 1 < 2) must record the new position rather
        // than attempt a pinch zoom.
        act(() => {
            result.current.handlePointerMove(pointer(1, 40, 40));
        });

        expect(mocks.zoomTimeline).not.toHaveBeenCalled();
    });

    it('defaults a missing audio offset to 0 when starting a slip drag', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        // The clip carries no audioOffsetBeats — the slip start must fall back to 0.
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 4 }] }],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({
                button: 0,
                clientX: 100,
                clientY: 50,
                ctrlKey: true,
                shiftKey: true,
            } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 250, clientY: 50 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 250, clientY: 50 } as any);
        });

        // 150px / 100ppb = 1.5 beats from a base offset of 0.
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'slipClipContent',
            payload: { clipId: 'c1', clipType: 'audio', offset: 1.5 },
        });
    });

    it('defaults a missing midi offset to 0 when starting a slip drag on a midi clip', () => {
        mocks.hitTestClip.mockReturnValue({ clipId: 'cm', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'cm', type: 'midi', startBeat: 0, endBeat: 4 }] }],
        };
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({
                button: 0,
                clientX: 100,
                clientY: 50,
                ctrlKey: true,
                shiftKey: true,
            } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 200, clientY: 50 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 200, clientY: 50 } as any);
        });

        // 100px / 100ppb = 1.0 beats from a base offset of 0.
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'slipClipContent',
            payload: { clipId: 'cm', clipType: 'midi', offset: 1 },
        });
    });

    it('broadcasts cursor presence to collaborators while dragging (throttled)', () => {
        mocks.collaborationStoreValue.value = { isEnabled: true };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 4 }] }],
        };
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [{ id: 't1', height: 100, clips: [] }],
            tempo: 120,
        });
        mocks.getTrackAtY.mockReturnValue({ index: 0 });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 100, clientY: 50 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 300, clientY: 50 } as any);
        });

        // The cursor presence delta must carry the dragged-to beat (cursor-only,
        // no playheadBeat) and a resolved track id.
        expect(mocks.broadcastPresence).toHaveBeenCalledWith(
            expect.objectContaining({ cursorBeat: expect.any(Number) })
        );
        const presenceCall = mocks.broadcastPresence.mock.calls[0]![0];
        expect(presenceCall).not.toHaveProperty('playheadBeat');
        expect(presenceCall.cursorTrackId).not.toBeUndefined();
    });

    it('snaps a stretch (trim-end) drag to the nearest zero crossing for audio clips', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'select',
            selectedClipIds: [],
            automationVisibility: 'hidden',
        };
        mocks.preferencesStoreValue.value = { snapToZeroCrossing: true };
        mocks.trackStoreValue.value = {
            tracks: [{ id: 't1', clips: [{ id: 'c1', type: 'audio', startBeat: 0, endBeat: 4 }] }],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.hitTestClipEdge.mockReturnValue({ edge: 'right' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'stretch',
        });
        mocks.snapToZeroCrossing.mockReturnValue(7);
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 200, clientY: 20 } as any);
        });

        // snapToZeroCrossing was consulted for the audio clip and its result (7) used.
        expect(mocks.snapToZeroCrossing).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'c1' }),
            expect.any(Number)
        );
    });

    it('previews the loop length the first end drag of a looped clip without one will store', () => {
        // clearAllMocks keeps a return value an earlier case pinned on the grid snap.
        mocks.snapToGrid.mockReset().mockImplementation((beat: number) => beat);
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [{ id: 'c1', type: 'midi', startBeat: 0, endBeat: 4, loopEnabled: true }],
                },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.hitTestClipEdge.mockReturnValue({ edge: 'right' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'stretch',
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 400, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 1000, clientY: 20 } as any);
        });

        expect(clipDragPreviewRef.current?.positions.get('c1')).toMatchObject({ endBeat: 10, loopLength: 4 });
    });

    it('previews the loop anchor moving with a dragged clip', () => {
        mocks.snapToGridOrClips.mockReset().mockImplementation((beat: number) => beat);
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'midi',
                            startBeat: 8,
                            endBeat: 16,
                            loopEnabled: true,
                            loopLength: 4,
                            loopOriginBeat: 8,
                        },
                    ],
                },
                { id: 't2', clips: [] },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 8,
            endBeat: 16,
            offsetBeat: 0,
            mode: 'move',
        });
        mocks.getTrackAtY.mockReturnValue({ index: 0 });
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [
                { id: 't1', kind: 'midi', height: 100, clips: [{ id: 'c1', startBeat: 8, endBeat: 16 }] },
                { id: 't2', kind: 'midi', height: 100, clips: [] },
            ],
            tempo: 120,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 800, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 1000, clientY: 20 } as any);
        });

        expect(clipDragPreviewRef.current?.positions.get('c1')).toMatchObject({
            trackId: 't1',
            startBeat: 10,
            endBeat: 18,
            loopOriginBeat: 10,
        });
    });

    it('stops a trim-end drag at the end of the clip source and commits that previewed end', () => {
        const oldTransport = transportStore.value;
        const oldMap = tempoMapStore.value;
        transportStore.set({ ...defaultTransportState, tempo: 60 });
        tempoMapStore.set({ changes: [] });
        // A 6 s source entered at its start: at 60 BPM it runs out on beat 6.
        mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
            bufferId === 'buffer-1' ? { length: 6 * 48_000, sampleRate: 48_000 } : null
        );
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            audioBufferId: 'buffer-1',
                            startBeat: 0,
                            endBeat: 4,
                            audioOffsetSeconds: 0,
                        },
                    ],
                },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.hitTestClipEdge.mockReturnValue({ edge: 'right' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'stretch',
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
        try {
            act(() => {
                result.current.handleMouseDown({ button: 0, clientX: 400, clientY: 20 } as any);
            });
            // x=1000 at 100 px/beat asks for beat 10, past the source end.
            act(() => {
                result.current.handleMouseMove({ clientX: 1000, clientY: 20 } as any);
            });

            expect(clipDragPreviewRef.current?.positions.get('c1')?.endBeat).toBeCloseTo(6, 9);

            act(() => {
                result.current.handleMouseUp({ button: 0, clientX: 1000, clientY: 20 } as any);
            });

            expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'trimClipEnd',
                payload: { clipId: 'c1', newEndBeat: expect.closeTo(6, 9) },
            });
        } finally {
            transportStore.set(oldTransport);
            tempoMapStore.set(oldMap);
            mocks.getCachedAudioBuffer.mockImplementation(() => null);
        }
    });

    it('keeps a zero-crossing snap past the source end within the source', () => {
        const oldTransport = transportStore.value;
        const oldMap = tempoMapStore.value;
        transportStore.set({ ...defaultTransportState, tempo: 60 });
        tempoMapStore.set({ changes: [] });
        // A 6 s source entered at its start: at 60 BPM it runs out on beat 6.
        mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
            bufferId === 'buffer-1' ? { length: 6 * 48_000, sampleRate: 48_000 } : null
        );
        mocks.preferencesStoreValue.value = { snapToZeroCrossing: true };
        // The nearest crossing to beat 5.5 lies past the source end.
        mocks.snapToZeroCrossing.mockReturnValue(6.5);
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c1',
                            type: 'audio',
                            audioBufferId: 'buffer-1',
                            startBeat: 0,
                            endBeat: 4,
                            audioOffsetSeconds: 0,
                        },
                    ],
                },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.hitTestClipEdge.mockReturnValue({ edge: 'right' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'stretch',
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));
        try {
            act(() => {
                result.current.handleMouseDown({ button: 0, clientX: 400, clientY: 20 } as any);
            });
            // x=550 at 100 px/beat asks for beat 5.5, inside the source.
            act(() => {
                result.current.handleMouseMove({ clientX: 550, clientY: 20 } as any);
            });

            expect(clipDragPreviewRef.current?.positions.get('c1')?.endBeat).toBeCloseTo(6, 9);
        } finally {
            transportStore.set(oldTransport);
            tempoMapStore.set(oldMap);
            mocks.getCachedAudioBuffer.mockImplementation(() => null);
            mocks.preferencesStoreValue.value = {};
        }
    });

    it('skips selected ids that have no preview original during a multi-clip move', () => {
        mocks.trackStoreValue.value = {
            tracks: [
                { id: 't1', clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] },
                { id: 't2', clips: [] },
            ],
        };
        mocks.clipSelectionStoreValue.value = {
            selectedClipId: 'c1',
            selectedClipIds: ['c1', 'c2'], // c2 has no preview original — must be skipped.
            marqueeSelection: null,
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'move',
        });
        mocks.getTrackAtY.mockReturnValue({ index: 1 });
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [
                { id: 't1', height: 100, clips: [{ id: 'c1', startBeat: 0, endBeat: 4 }] },
                { id: 't2', height: 100, clips: [] },
            ],
            tempo: 120,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 300, clientY: 120 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 300, clientY: 120 } as any);
        });

        // Only c1 (which has an original) enters the dispatch; c2 is skipped silently.
        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'moveClips',
            payload: {
                moves: [{ clipId: 'c1', trackId: 't2', startBeat: 3 }],
                ripple: false,
            },
        });
        expect(mocks.moveClip).not.toHaveBeenCalled();
    });

    it('dispatches a ripple same-track move through moveClips and never writes from the gesture', () => {
        mocks.workspaceStoreValue.value = {
            activeTool: 'select',
            selectedClipIds: [],
            automationVisibility: 'hidden',
            rippleEditing: true,
        };
        mocks.trackStoreValue.value = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', type: 'audio', startBeat: 0, endBeat: 4 },
                        { id: 'c2', type: 'audio', startBeat: 4, endBeat: 8 },
                    ],
                },
            ],
        };
        mocks.hitTestClip.mockReturnValue({ clipId: 'c1', trackId: 't1' });
        mocks.beginClipDrag.mockReturnValue({
            clipId: 'c1',
            sourceTrackId: 't1',
            startBeat: 0,
            endBeat: 4,
            offsetBeat: 0,
            mode: 'move',
        });
        mocks.getTrackAtY.mockReturnValue({ index: 0 });
        mocks.buildTimelineRenderModel.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    height: 100,
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 8 },
                    ],
                },
            ],
            tempo: 120,
        });
        const { result } = renderHook(() => useTimelineInteractions(canvasRef as any));

        act(() => {
            result.current.handleMouseDown({ button: 0, clientX: 0, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseMove({ clientX: 200, clientY: 20 } as any);
        });
        act(() => {
            result.current.handleMouseUp({ button: 0, clientX: 200, clientY: 20 } as any);
        });

        // The gesture carries intent only: the handler plans the ripple move,
        // writes it, and records the 'Move clip (ripple)' history entry.
        expect(mocks.executeUserAppAction).toHaveBeenCalledOnce();
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'moveClips',
            payload: {
                moves: [{ clipId: 'c1', trackId: 't1', startBeat: 2 }],
                ripple: true,
            },
        });
        expect(mocks.planRippleMove).not.toHaveBeenCalled();
        expect(mocks.rippleMoveClip).not.toHaveBeenCalled();
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.pushUndoEntry).not.toHaveBeenCalled();
    });
});
