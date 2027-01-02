import { type ReactElement, useSyncExternalStore } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import { ConfirmDialog } from '#/infra/dialogService/ConfirmDialog';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { TrackContextMenu } from '../TrackContextMenu';
import { TrackListView } from '../TrackListView';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

/**
 * Deleting a track from the UI must be undoable.
 *
 * The app has two delete gestures for a track — the context menu's "Delete
 * Track" and the Delete/Backspace key on the track list — and an undoable
 * `removeTrack` *action* whose handler snapshots the clips, devices, routing,
 * automation lanes, MIDI and takes so `restoreTrack` can replay them. Both
 * gestures called the bare `removeTrack` use case instead, which captures
 * nothing, so a track (and everything on it) left the project unrecoverably
 * while the identical AI-driven delete stayed undoable.
 *
 * The observable is the project itself: delete, press undo, and the track is
 * back with its clip still on it. Everything under the click is real — the
 * Arrangement handler map, `executeAppAction`, a real Automerge document, the
 * real undo stack. Stubbed seams this assertion does not read: `confirmUser`,
 * `useContextMenuDismiss`, AiRuntime `injectPromptDraft`, the AudioEngine
 * use-case surface, Routing sidechain/send fan-out, and
 * `projectTrackToLiveStrip`.
 *
 * Graph-cut (non-spread listings, not fake handler maps): AiRuntime/useCases,
 * WorkspaceShell/useCases, MIDI/useCases, Yeast/useCases, and Knead/useCases.
 * WorkspaceShell setWorkspaceMode (TrackListView), the MIDI/useCases barrel names the
 * remaining graph imports, Yeast `hydrateYeastCrdtProjection`, and Knead
 * pitch-analysis hydration return live `actual.*`; AiRuntime lists only the
 * stubbed `injectPromptDraft`. `getArrangementHandlers` / `setArrangementEventBus`
 * stay live via relative imports.
 */

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));
vi.mock('#/utils/UI/useContextMenuDismiss', () => ({ useContextMenuDismiss: vi.fn() }));
// Non-spread listing of injectPromptDraft — TrackListView is the only
// delete/undo-graph importer of AiRuntime/useCases.
vi.mock('#/modules/AiRuntime/useCases', () => ({
    injectPromptDraft: vi.fn(),
}));
// Non-spread listing: TrackListView imports setWorkspaceMode.
vi.mock('#/modules/WorkspaceShell/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/WorkspaceShell/useCases')>(
        '#/modules/WorkspaceShell/useCases'
    );
    return {
        setWorkspaceMode: actual.setWorkspaceMode,
    };
});
// Non-spread listing of MIDI names the remaining graph imports through the
// barrel — Arrangement handler/use-case wiring (removeTrack, armTrack, clip
// glue/split, handleDiscardDuplicatedClip, freeze bounce, …) and the composition
// root's `registerProjectSlotProjections` for `projectDrumPreviewCandidateNotes`.
vi.mock('#/modules/MIDI/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/MIDI/useCases')>('#/modules/MIDI/useCases');
    return {
        captureEventPositionAt: actual.captureEventPositionAt,
        prepareRecordedControllersCommit: actual.prepareRecordedControllersCommit,
        captureRecordedControllerRetirement: actual.captureRecordedControllerRetirement,
        replaceFrozenMidiTakeRow: actual.replaceFrozenMidiTakeRow,
        sealHeldRecordedMidiNotes: actual.sealHeldRecordedMidiNotes,
        snapshotMidiClipData: actual.snapshotMidiClipData,
        isExactMidiClipDataActionSnapshot: actual.isExactMidiClipDataActionSnapshot,
        isValidMidiClipGlueTransition: actual.isValidMidiClipGlueTransition,
        decodeMidiClipDataSnapshots: actual.decodeMidiClipDataSnapshots,
        adaptGrooveTemplateForConsumer: vi.fn(),
        appendMidiNotes: vi.fn(),
        getMidiClipNotesSnapshot: actual.getMidiClipNotesSnapshot,
        matchesArpeggioProjection: actual.matchesArpeggioProjection,
        areMidiNoteSnapshotsEqual: actual.areMidiNoteSnapshotsEqual,
        projectArpeggio: actual.projectArpeggio,
        readArpeggioSettings: actual.readArpeggioSettings,
        isValidMidiNoteSnapshot: actual.isValidMidiNoteSnapshot,
        projectSyncopatedArpeggio: actual.projectSyncopatedArpeggio,
        canPrepareMidiClipGlueState: vi.fn(),
        downloadMidiFile: actual.downloadMidiFile,
        commitRecordedControllers: actual.commitRecordedControllers,
        endRecordedControllerTake: actual.endRecordedControllerTake,
        takePendingOverdubPass: actual.takePendingOverdubPass,
        discardRecordedControllers: actual.discardRecordedControllers,
        planRecordedControllers: actual.planRecordedControllers,
        duplicateClipNotes: actual.duplicateClipNotes,
        duplicateMidiClipData: actual.duplicateMidiClipData,
        getGrooveTemplate: vi.fn(),
        getMidiInputTrack: actual.getMidiInputTrack,
        getMidiInputTrackOwnerId: actual.getMidiInputTrackOwnerId,
        getMidiInputTrackRevision: actual.getMidiInputTrackRevision,
        getMidiStoreState: actual.getMidiStoreState,
        getNotesForClip: vi.fn(() => []),
        getScopedGrooveAssignment: vi.fn(),
        getScopedGrooveConsumerId: vi.fn(),
        getStraightGrooveTemplateId: vi.fn(),
        hasActiveStepRecordingDependency: actual.hasActiveStepRecordingDependency,
        mergeImportedMidiClipNotes: actual.mergeImportedMidiClipNotes,
        midiClipGlueStateMatches: actual.midiClipGlueStateMatches,
        midiClipSplitStateMatches: actual.midiClipSplitStateMatches,
        prepareMidiClipFanOutState: actual.prepareMidiClipFanOutState,
        prepareMidiClipGlueState: actual.prepareMidiClipGlueState,
        prepareMidiClipSplit: actual.prepareMidiClipSplit,
        projectMidiClipWindow: actual.projectMidiClipWindow,
        projectMidiClipPlayback: actual.projectMidiClipPlayback,
        projectDrumPreviewCandidateNotes: actual.projectDrumPreviewCandidateNotes,
        projectMidiNotesByClipIdThroughRestores: actual.projectMidiNotesByClipIdThroughRestores,
        readMidiFile: actual.readMidiFile,
        removeMidiClipData: actual.removeMidiClipData,
        restoreGrooveAssignment: vi.fn(),
        restoreMidiClipData: actual.restoreMidiClipData,
        restoreMidiClipGlueState: actual.restoreMidiClipGlueState,
        restoreMidiClipNotes: actual.restoreMidiClipNotes,
        restoreMidiClipSplitState: actual.restoreMidiClipSplitState,
        serializeMidiStateForClips: actual.serializeMidiStateForClips,
        setMidiInputTrack: actual.setMidiInputTrack,
        setNotesForClip: actual.setNotesForClip,
        isMidiRowCoordinateCapture: vi.fn<typeof import('#/modules/MIDI/useCases').isMidiRowCoordinateCapture>(),
        prepareClipMidiRowCoordinateShift:
            vi.fn<typeof import('#/modules/MIDI/useCases').prepareClipMidiRowCoordinateShift>(),
        shiftClipMidiNotes: vi.fn(),
        splitMidiNotesAtBeat: actual.splitMidiNotesAtBeat,
    };
});
// Non-spread listing of hydrateYeastCrdtProjection, which projectSlotProjections
// imports — TrackListView imports no Yeast/useCases names.
vi.mock('#/modules/Yeast/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/Yeast/useCases')>('#/modules/Yeast/useCases');
    return {
        hydrateYeastCrdtProjection: actual.hydrateYeastCrdtProjection,
    };
});
// Non-spread listing of hydrateKneadFromTrackStore plus pitch-analysis names
// handleReverseClip, reverseClip, and handleRestoreReversedClip import.
vi.mock('#/modules/Knead/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/Knead/useCases')>('#/modules/Knead/useCases');
    return {
        captureClipPitchAnalysis: actual.captureClipPitchAnalysis,
        clearClipPitchAnalysis: actual.clearClipPitchAnalysis,
        hydrateKneadFromTrackStore: actual.hydrateKneadFromTrackStore,
        restoreClipPitchAnalysis: actual.restoreClipPitchAnalysis,
    };
});
vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: vi.fn(() => ({ isCurrent: () => true })),
    exportProjectFile: vi.fn(),
    newProject: vi.fn(),
    pendingProjectReplacements: { capture: vi.fn(() => () => true), withdraw: vi.fn() },
    pickFiles: vi.fn(),
    prepareProjectSaveSnapshot: vi.fn(),
    saveProject: vi.fn(),
    saveProjectBeforeReplacement: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        isNativeProgrammeOutputOwned: () => false,
        setTrackVcaMultiplier: vi.fn(),
        requestNativeLiveClipMove: vi.fn(),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        formatAudioInputSelection: actual.formatAudioInputSelection,
        parseAudioInputSelection: actual.parseAudioInputSelection,
        engineSampleRateOf: vi.fn((): number | null => null),
        acceptsSidechainInput: actual.acceptsSidechainInput,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        subgraphPrintInputsMatch: vi.fn(() => true),
        subscribeSubgraphPrintInputStores: vi.fn(() => () => undefined),
        openCachedAudioBufferHold: vi.fn(() => {
            throw new Error('Unexpected audio buffer residency hold in this fixture');
        }),
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        applyRuntimeGraphDelta: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        discardDecodedAudioFile: vi.fn(),
        getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
        getAudioDevices: vi.fn(() => Promise.resolve([])),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(() => 0),
        getMixLatencySeconds: vi.fn(() => 0),
        getDeviceChainTailSeconds: vi.fn(() => 0),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getMasterAnalyser: vi.fn(() => null),
        getMasterPeakLevel: vi.fn(() => null),
        getMasterSpectrumAnalyser: vi.fn(),
        isMasterSpectrumWholeMix: vi.fn(() => true),
        getRuntimeGraphRevision: vi.fn(() => 0),
        getTrackAnalyser: vi.fn(() => null),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(() => true),
        removeBusStrip: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(() => null),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        stopInputMonitoring: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
    };
});
vi.mock('#/modules/Routing/useCases', () => ({
    addSidechainRoute: vi.fn(),
    addSidechainRouteSnapshot: vi.fn(),
    readSidechainRouteSnapshot: vi.fn(),
    ensureBusStrip: vi.fn(),
    getSidechainRoutesForTrack: vi.fn(),
    hydrateSidechainRoutes: vi.fn(),
    removeSend: vi.fn(),
    removeSidechainRoute: vi.fn(),
    removeSidechainRouteSnapshot: vi.fn(),
    setBusGain: vi.fn(),
    setSend: vi.fn(),
    setSidechainRoutes: vi.fn(),
    getAllSidechainRoutes: vi.fn(() => []),
    wireSidechainRoutes: vi.fn(),
    // Returns the finalizer the restore handler pushes straight into its
    // post-commit effect list, so it has to be callable.
    restoreSidechainRoutes: vi.fn(() => () => undefined),
}));
vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: vi.fn(),
}));

/**
 * The remove handlers publish `track.removed` through
 * the DI event bus, which only `bootstrap.ts` wires. A recording stub keeps the
 * post-commit effect list runnable without pulling the composition root in.
 */
class RecordingArrangementEventBus extends ArrangementEventBus {
    readonly emitted: string[] = [];
    emit(event: string): Promise<void> {
        this.emitted.push(event);
        return Promise.resolve();
    }
}

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const TRACK_ID = 'track-to-delete';
const OTHER_TRACK_ID = 'track-that-stays';
const CLIP_ID = 'clip-on-the-deleted-track';

function seedProject(): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: TRACK_ID,
                name: 'Lead Vocal',
                kind: 'audio',
                activeAlternativeId: `alt-${TRACK_ID}`,
                alternatives: [{ id: `alt-${TRACK_ID}`, name: 'Alternative 1', clips: [] }],
                clips: [
                    {
                        id: CLIP_ID,
                        trackId: TRACK_ID,
                        name: 'Take 3',
                        startBeat: 12,
                        endBeat: 20,
                        type: 'audio',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#ff0000',
                        locked: false,
                        muted: false,
                    },
                ],
            }),
            TrackDummy.create({
                id: OTHER_TRACK_ID,
                name: 'Drums',
                kind: 'audio',
                activeAlternativeId: `alt-${OTHER_TRACK_ID}`,
                alternatives: [{ id: `alt-${OTHER_TRACK_ID}`, name: 'Alternative 1', clips: [] }],
            }),
        ],
        selectedTrackId: TRACK_ID,
        ghostClips: [],
    });
}

function trackIds(): string[] {
    return (trackStore.value?.tracks ?? []).map((track) => track.id);
}

function deletedTrackClipSpan(): Array<{ id: string; startBeat: number; endBeat: number }> {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID);
    return (track?.clips ?? []).map((clip) => ({ id: clip.id, startBeat: clip.startBeat, endBeat: clip.endBeat }));
}

function seedTracks(ids: readonly string[], selectedTrackId: string | null): void {
    trackStore.set({
        tracks: ids.map((id, index) =>
            TrackDummy.create({
                id,
                name: `Track ${index + 1}`,
                kind: 'audio',
                activeAlternativeId: `alt-${id}`,
                alternatives: [{ id: `alt-${id}`, name: 'Alternative 1', clips: [] }],
            })
        ),
        selectedTrackId,
        ghostClips: [],
    });
}

function getTrackRowById(trackId: string): HTMLElement {
    const row = document.querySelector<HTMLElement>(`[data-track-id="${trackId}"]`);
    if (!row) {
        throw new Error(`Expected row for ${trackId}`);
    }
    return row;
}

function TrackListWithEmptyState({ showOutsideControl = false }: { showOutsideControl?: boolean }): ReactElement {
    const tracks = useSyncExternalStore(trackStore.subscribeReact, trackStore.getSnapshot)?.tracks ?? [];

    return (
        <>
            <main id="main-content" data-focus-landmark="" tabIndex={-1}>
                {tracks.length > 0 ? <TrackListView /> : <div>No tracks</div>}
                {showOutsideControl ? <button type="button">Outside control</button> : null}
            </main>
            <ConfirmDialog />
        </>
    );
}

describe('deleting a track from the UI', () => {
    let notifications: NotifyPayload[];

    beforeEach(() => {
        vi.clearAllMocks();
        // `inject` caches the resolved factory on first call, so clearing the
        // container drops any bus a previous test captured before this fresh one.
        Container.clear();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('track delete undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setArrangementEventBus(new RecordingArrangementEventBus());
        vi.mocked(confirmUser).mockResolvedValue(true);
        seedProject();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it('puts the track and its clip back when the context-menu delete is undone', async () => {
        const track = trackStore.value!.tracks[0]!;
        render(
            <TooltipProvider>
                <TrackContextMenu track={track}>
                    <div data-testid="track-row">Lead Vocal</div>
                </TrackContextMenu>
            </TooltipProvider>
        );

        fireEvent.contextMenu(screen.getByTestId('track-row'));
        fireEvent.click(screen.getByText('Delete Track'));

        await vi.waitFor(() => {
            expect(trackIds()).toEqual([OTHER_TRACK_ID]);
        });

        await undo();

        // Position in the track list and the clip's span are both asserted: a
        // restore that appended a bare track would satisfy "the id is back".
        expect(trackIds()).toEqual([TRACK_ID, OTHER_TRACK_ID]);
        expect(deletedTrackClipSpan()).toEqual([{ id: CLIP_ID, startBeat: 12, endBeat: 20 }]);
        expect(notifications).toEqual([]);
    });

    it('puts the track and its clip back when the Delete-key delete is undone', async () => {
        render(
            <TooltipProvider>
                <TrackListView />
            </TooltipProvider>
        );

        const selectedRow = screen.getAllByRole('row')[0]!;
        fireEvent.keyDown(selectedRow, { key: 'Delete' });

        await vi.waitFor(() => {
            expect(trackIds()).toEqual([OTHER_TRACK_ID]);
        });

        await undo();

        expect(trackIds()).toEqual([TRACK_ID, OTHER_TRACK_ID]);
        expect(deletedTrackClipSpan()).toEqual([{ id: CLIP_ID, startBeat: 12, endBeat: 20 }]);
        expect(notifications).toEqual([]);
    });

    it('deletes nothing and records no history when the confirm is cancelled', async () => {
        vi.mocked(confirmUser).mockResolvedValue(false);
        const track = trackStore.value!.tracks[0]!;
        render(
            <TooltipProvider>
                <TrackContextMenu track={track}>
                    <div data-testid="track-row">Lead Vocal</div>
                </TrackContextMenu>
            </TooltipProvider>
        );

        fireEvent.contextMenu(screen.getByTestId('track-row'));
        fireEvent.click(screen.getByText('Delete Track'));

        await vi.waitFor(() => {
            expect(vi.mocked(confirmUser)).toHaveBeenCalled();
        });

        expect(trackIds()).toEqual([TRACK_ID, OTHER_TRACK_ID]);

        // Pins the negative: routing the delete through the undoable action
        // must not make a *cancelled* delete undoable-into-existence either.
        await undo();
        expect(trackIds()).toEqual([TRACK_ID, OTHER_TRACK_ID]);
    });

    describe('focus restoration with the real confirmation dialog', () => {
        beforeEach(async () => {
            const actual = await vi.importActual<typeof import('#/utils/Notification/confirmUser')>(
                '#/utils/Notification/confirmUser'
            );
            vi.mocked(confirmUser).mockImplementation(actual.confirmUser);
        });

        it.each(['Delete', 'Backspace'])(
            'returns focus to main after %s removes the last track on deferred commit',
            async (key) => {
                seedTracks([TRACK_ID], TRACK_ID);
                render(
                    <TooltipProvider>
                        <TrackListWithEmptyState />
                    </TooltipProvider>
                );

                let markStarted: () => void = () => undefined;
                const transactionStarted = new Promise<void>((resolve) => {
                    markStarted = resolve;
                });
                let releaseTransaction: () => void = () => undefined;
                const heldTransaction = new Promise<void>((resolve) => {
                    releaseTransaction = resolve;
                });
                const pendingTransaction = transactSnapshot(async () => {
                    markStarted();
                    await heldTransaction;
                });

                try {
                    await transactionStarted;

                    const row = getTrackRowById(TRACK_ID);
                    row.focus();
                    expect(row).toHaveFocus();

                    fireEvent.keyDown(row, { key });

                    const deleteButton = await screen.findByRole('button', { name: 'Delete track' });
                    fireEvent.click(deleteButton);

                    await vi.waitFor(() => {
                        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
                        expect(row).toHaveFocus();
                    });
                    expect(trackIds()).toEqual([TRACK_ID]);

                    releaseTransaction();
                    await pendingTransaction;

                    await vi.waitFor(() => {
                        expect(screen.queryByRole('grid', { name: 'Track list' })).not.toBeInTheDocument();
                        expect(screen.getByRole('main')).toHaveFocus();
                    });
                } finally {
                    releaseTransaction();
                    await pendingTransaction;
                }
            }
        );

        it('returns focus to main after Delete removes the last track immediately', async () => {
            seedTracks([TRACK_ID], TRACK_ID);
            render(
                <TooltipProvider>
                    <TrackListWithEmptyState />
                </TooltipProvider>
            );

            const row = getTrackRowById(TRACK_ID);
            row.focus();
            expect(row).toHaveFocus();

            fireEvent.keyDown(row, { key: 'Delete' });

            const deleteButton = await screen.findByRole('button', { name: 'Delete track' });
            fireEvent.click(deleteButton);

            await vi.waitFor(() => {
                expect(screen.queryByRole('grid', { name: 'Track list' })).not.toBeInTheDocument();
                expect(screen.getByRole('main')).toHaveFocus();
            });
        });

        it('keeps the row focused when the real confirmation is cancelled', async () => {
            seedTracks([TRACK_ID], TRACK_ID);
            render(
                <TooltipProvider>
                    <TrackListWithEmptyState />
                </TooltipProvider>
            );

            const row = getTrackRowById(TRACK_ID);
            row.focus();
            expect(row).toHaveFocus();

            fireEvent.keyDown(row, { key: 'Delete' });

            const cancelButton = await screen.findByRole('button', { name: 'Cancel' });
            fireEvent.click(cancelButton);

            await vi.waitFor(() => {
                expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
                expect(row).toHaveFocus();
            });
            expect(trackIds()).toEqual([TRACK_ID]);
        });

        it('focuses the next surviving row after confirming Delete on a middle track', async () => {
            seedTracks(['track-first', 'track-middle', 'track-last'], 'track-middle');
            render(
                <TooltipProvider>
                    <TrackListWithEmptyState />
                </TooltipProvider>
            );

            const row = getTrackRowById('track-middle');
            row.focus();
            expect(row).toHaveFocus();

            fireEvent.keyDown(row, { key: 'Delete' });

            const deleteButton = await screen.findByRole('button', { name: 'Delete track' });
            fireEvent.click(deleteButton);

            await vi.waitFor(() => {
                expect(trackIds()).toEqual(['track-first', 'track-last']);
                expect(document.querySelector('[data-track-id="track-last"]')).toHaveFocus();
            });
            expect(document.querySelector('[data-track-id="track-first"]')).not.toHaveFocus();
            expect(screen.getByRole('main')).not.toHaveFocus();
        });

        it('focuses the previous surviving row after confirming Delete on the last of multiple tracks', async () => {
            seedTracks(['track-first', 'track-middle', 'track-last'], 'track-last');
            render(
                <TooltipProvider>
                    <TrackListWithEmptyState />
                </TooltipProvider>
            );

            const row = getTrackRowById('track-last');
            row.focus();
            expect(row).toHaveFocus();

            fireEvent.keyDown(row, { key: 'Delete' });

            const deleteButton = await screen.findByRole('button', { name: 'Delete track' });
            fireEvent.click(deleteButton);

            await vi.waitFor(() => {
                expect(trackIds()).toEqual(['track-first', 'track-middle']);
                expect(document.querySelector('[data-track-id="track-middle"]')).toHaveFocus();
            });
        });

        it('preserves outside focus on deferred last-track removal', async () => {
            seedTracks([TRACK_ID], TRACK_ID);
            render(
                <TooltipProvider>
                    <TrackListWithEmptyState showOutsideControl />
                </TooltipProvider>
            );

            let markStarted: () => void = () => undefined;
            const transactionStarted = new Promise<void>((resolve) => {
                markStarted = resolve;
            });
            let releaseTransaction: () => void = () => undefined;
            const heldTransaction = new Promise<void>((resolve) => {
                releaseTransaction = resolve;
            });
            const pendingTransaction = transactSnapshot(async () => {
                markStarted();
                await heldTransaction;
            });

            try {
                await transactionStarted;

                const row = getTrackRowById(TRACK_ID);
                row.focus();
                expect(row).toHaveFocus();

                fireEvent.keyDown(row, { key: 'Delete' });

                const deleteButton = await screen.findByRole('button', { name: 'Delete track' });
                fireEvent.click(deleteButton);

                await vi.waitFor(() => {
                    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
                    expect(row).toHaveFocus();
                });

                const outsideControl = screen.getByRole('button', { name: 'Outside control' });
                outsideControl.focus();
                expect(outsideControl).toHaveFocus();

                releaseTransaction();
                await pendingTransaction;

                await vi.waitFor(() => {
                    expect(screen.queryByRole('grid', { name: 'Track list' })).not.toBeInTheDocument();
                });

                await new Promise<void>((resolve) => {
                    requestAnimationFrame(() => {
                        requestAnimationFrame(() => {
                            resolve();
                        });
                    });
                });

                expect(outsideControl).toHaveFocus();
                expect(screen.getByRole('main')).not.toHaveFocus();
            } finally {
                releaseTransaction();
                await pendingTransaction;
            }
        });
    });
});
