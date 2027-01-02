import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

// Consolidate bounces through an offline render; jsdom has no audio graph, so the
// render seam resolves a fake buffer while the stores and history stay real.
const renderTrackOfflineMock = vi.hoisted(() => vi.fn());
vi.mock('../../../useCases/freezeBounce/renderOffline', () => ({
    renderTrackOffline: renderTrackOfflineMock,
}));

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultKneadState, kneadStore } from '#/modules/Knead/stores';
import { kneadClipOperations, updateClipKneadState } from '#/modules/Knead/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { readClipSatelliteEntry, writeClipSatelliteEntry } from '../../../stores/clipSatelliteState';
import { clipSelectionStore, defaultClipSelectionState } from '../../../stores/clipSelectionStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { findClipWriteRefusal } from '../../../useCases/findClipWriteRefusal';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { updateKneadClipAudio } from '../../../useCases/updateKneadClipAudio';
import { updateKneadClipState } from '../../../useCases/updateKneadClipState';

beforeEach(() => {
    fillCommandRegisteredPorts();
    kneadClipOperations.configure({
        updateAudio: updateKneadClipAudio,
        updateState: updateKneadClipState,
        findWriteRefusal: findClipWriteRefusal,
        captureRootIdentity: captureProjectRootIdentity,
    });
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
});

// `disableTrack` and the solo-safe path drive the live engine strip, which jsdom's
// stubbed AudioContext cannot build. The subject here is what project truth holds after
// undo, so the engine seam is stubbed rather than exercised.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        isNativeProgrammeOutputOwned: () => false,
        setTrackVcaMultiplier: vi.fn(),
        requestNativeLiveClipMove: vi.fn(),
        captureLiveClapAuxReturnRemoval: vi.fn(() => null),
        clearParkedNativeClapAuxReturn: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        configureAudioDeviceRuntimeSink: actual.configureAudioDeviceRuntimeSink,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        engineSampleRateOf: vi.fn((): number | null => null),
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: actual.captureOfflineRenderSessionSource,
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        captureOfflineRenderProjectSource: actual.captureOfflineRenderProjectSource,
        captureOfflineRenderRuntimeInput: actual.captureOfflineRenderRuntimeInput,
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        ensureBusStrip: vi.fn(),
        getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
        getAudioDevices: vi.fn(() => Promise.resolve([])),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: actual.getFrozenTrackPrintedLatency,
        getEngineState: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        getMasterAnalyser: vi.fn(() => null),
        getRuntimeGraphRevision: vi.fn(),
        getTrackAnalyser: vi.fn(() => null),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        removeBusStrip: vi.fn(),
        removeSend: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),
        reconcileAutoInputMonitoring: vi.fn(),
        startInputMonitoring: vi.fn(() => Promise.resolve(false)),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setBusGain: vi.fn(),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSolo: vi.fn(),
        setTrackSoloGate: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        addMidiFxToStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        wireSidechainRoute: vi.fn(),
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

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function track(trackId: string) {
    return trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
}

/** Mutate the store behind the command layer's back, standing in for a collaborator's
 *  edit — or the same user's later edit — landing between the forward action and undo. */
function divergeTrack(trackId: string, patch: Record<string, unknown>): void {
    const state = trackStore.value!;
    trackStore.set({
        ...state,
        tracks: state.tracks.map((candidate) => (candidate.id === trackId ? { ...candidate, ...patch } : candidate)),
    });
}

/** A non-silent buffer: `detectSilentBake` refuses an all-zero render. */
function createFakeAudioBuffer(): AudioBuffer {
    const channelData = new Float32Array(128).fill(0.5);
    return {
        duration: 1,
        getChannelData: () => channelData,
        length: channelData.length,
        numberOfChannels: 2,
        sampleRate: 48000,
    } as unknown as AudioBuffer;
}

async function run(action: AppAction) {
    return executeAppAction(action, { source: 'manual' });
}

describe('track-state guarded undo integration', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('track state undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'track-1', name: 'Vocals', kind: 'audio' }),
                TrackDummy.create({ id: 'track-2', name: 'Synth', kind: 'midi' }),
                TrackDummy.create({ id: 'track-3', name: 'Pad', kind: 'midi' }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set(null);
        clipSelectionStore.set(defaultClipSelectionState);
        // The guard reads both of these now, so a note or a retune left behind by one
        // case would decide the next one's conflict.
        midiStore.set({
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        kneadStore.set({ ...defaultKneadState });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    // The whole-track clip-collection rewrites — cut, paste, flatten, consolidate —
    // share one guarded inverse, `restoreTrackClipStates`. What makes them worth an
    // integration test rather than a handler unit test is that the state they destroy
    // does not live on the clip: a clip's gain envelope hangs off clip identity in a
    // separate store, and flatten overwrites seven track-level fields besides `clips`.
    // A handler test that stubs those stores cannot observe either loss.
    describe('clip-collection rewrites', () => {
        const gainEnvelope = {
            clipId: 'clip-1',
            points: [
                { id: 'gain-1', beatOffset: 0, gainDb: -12 },
                { id: 'gain-2', beatOffset: 2, gainDb: 0 },
            ],
            enabled: true,
        };

        function seedClipWithEnvelope() {
            const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', startBeat: 0, endBeat: 4 });
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: state.tracks.map((candidate) =>
                    candidate.id === 'track-1' ? { ...candidate, clips: [clip] } : candidate
                ),
            });
            writeClipSatelliteEntry({ clipId: 'clip-1', gainEnvelope, warpState: null });
            clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipId: 'clip-1' });
            return clip;
        }

        it('cut: gives back the clip and the gain envelope drawn on it', async () => {
            const clip = seedClipWithEnvelope();
            expect(readClipSatelliteEntry('clip-1').gainEnvelope).toMatchObject({ enabled: true });

            await run({ type: 'cutClip' });
            expect(track('track-1')?.clips).toEqual([]);
            // `removeClip` runs `removeClipSatelliteData`, so the envelope is gone too.
            expect(readClipSatelliteEntry('clip-1').gainEnvelope).toBeNull();

            await undo();
            expect(track('track-1')?.clips).toEqual([clip]);
            // The decisive assertion: an inverse carrying only `clips` gives the clip
            // back with a flat envelope, silently discarding the automation the musician
            // drew on it.
            expect(readClipSatelliteEntry('clip-1').gainEnvelope).toMatchObject({
                clipId: 'clip-1',
                enabled: true,
                points: [
                    { beatOffset: 0, gainDb: -12 },
                    { beatOffset: 2, gainDb: 0 },
                ],
            });

            await redo();
            expect(track('track-1')?.clips).toEqual([]);
        });

        it('cut: conflicts rather than overwriting a clip added to the track after the cut', async () => {
            seedClipWithEnvelope();
            await run({ type: 'cutClip' });

            const later = ClipDummy.create({ id: 'clip-later', trackId: 'track-1' });
            divergeTrack('track-1', { clips: [later] });

            await undo();

            // Restoring here would delete a clip the undo entry knows nothing about.
            expect(track('track-1')?.clips).toEqual([later]);
        });

        it('cut: conflicts rather than clobbering a device chain added to the track after the cut', async () => {
            seedClipWithEnvelope();
            await run({ type: 'cutClip' });

            const collaboratorDevices = [
                { id: 'device-late', type: 'reverb', name: 'Reverb', bypassed: false, parameterValues: { mix: 0.4 } },
            ];
            divergeTrack('track-1', { devices: collaboratorDevices });

            await undo();

            // The decisive assertion: `cutClip` never touched `devices`, but its snapshot
            // carries them and the restore writes them back unconditionally. A guard that
            // reads only the clip id sequence authorises that write, and the plugin a
            // collaborator added after the cut disappears with no conflict reported.
            expect(track('track-1')?.devices).toEqual(collaboratorDevices);
            // Nothing is written at all — the whole batch is refused, so the cut clip
            // stays cut rather than half-restoring the track.
            expect(track('track-1')?.clips).toEqual([]);
            expect(readClipSatelliteEntry('clip-1').gainEnvelope).toBeNull();
        });

        it('cut: conflicts rather than reinstating a superseded device-state payload', async () => {
            const device = {
                id: 'device-toaster',
                type: 'toaster',
                name: 'Toaster',
                bypassed: false,
                parameterValues: {},
                deviceState: { version: 1, data: { kitId: 'kit-808', pads: ['kick', 'snare'] } },
            };
            divergeTrack('track-1', { devices: [device] });
            seedClipWithEnvelope();
            await run({ type: 'cutClip' });

            // `setDeviceState` — the only writer of this slot — is `undoable: false`, so
            // swapping the kit after the cut files no undo entry of its own to protect it.
            divergeTrack('track-1', {
                devices: [{ ...device, deviceState: { version: 1, data: { kitId: 'kit-909', pads: ['kick'] } } }],
            });

            await undo();

            // The decisive assertion: `deviceState` is authored project truth that nothing
            // recomputes, and the restore replaces `devices` wholesale. A guard blind to it
            // reinstates the old kit here; the session store keeps the track sounding right,
            // so the loss only surfaces on the next project open.
            expect(track('track-1')?.devices[0]?.deviceState).toEqual({
                version: 1,
                data: { kitId: 'kit-909', pads: ['kick'] },
            });
            expect(track('track-1')?.clips).toEqual([]);
        });

        /** Seed a second clip on `track-1` so the cut has a sibling to spare. */
        function seedSiblingClip() {
            const sibling = ClipDummy.create({ id: 'clip-sibling', trackId: 'track-1', startBeat: 8, endBeat: 12 });
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: state.tracks.map((candidate) =>
                    candidate.id === 'track-1' ? { ...candidate, clips: [...candidate.clips, sibling] } : candidate
                ),
            });
            return sibling;
        }

        it('cut: conflicts rather than reverting a Knead retune on a clip that only shares the track', async () => {
            seedClipWithEnvelope();
            seedSiblingClip();
            kneadStore.set({ ...defaultKneadState });
            // The sibling is already retuned when the cut is taken, so the cut's snapshot
            // carries a real payload — which is what makes the later divergence an edit
            // the restore would throw away rather than an absence it has nothing to say
            // about. The seeded-default case is a separate test, and must *not* conflict.
            updateClipKneadState('clip-sibling', (state) => ({ ...state, retuneSpeedMs: 12, humanizePercent: 10 }));
            await run({ type: 'cutClip' });
            // Only the selected clip goes; the sibling is untouched by the cut, and its
            // id keeps the same position in what is left.
            expect(track('track-1')?.clips.map((clip) => clip.id)).toEqual(['clip-sibling']);

            // The reachable single-user case: retune a *different* clip on the same track
            // in the Knead editor. `updateClipKneadState` writes through
            // `updateClipInStore` without going through `executeAppAction`, so this files
            // no undo entry of its own — exactly the situation `deviceState` is in.
            updateClipKneadState('clip-sibling', (state) => ({ ...state, retuneSpeedMs: 4, humanizePercent: 90 }));
            const retuned = track('track-1')?.clips[0]?.kneadState;
            expect(retuned).toMatchObject({ retuneSpeedMs: 4, humanizePercent: 90 });

            await undo();

            // The decisive assertion: the cut's snapshot carries the sibling clip as it
            // stood *before* the retune, and the restore replaces the whole clip array.
            // A guard that compares only the clip id sequence sees no change — the
            // sibling's id is in the same position on both sides — authorises the write,
            // and the retune is gone with no conflict reported.
            expect(track('track-1')?.clips[0]?.kneadState).toMatchObject({
                retuneSpeedMs: 4,
                humanizePercent: 90,
            });
            // Nothing is written at all, so the cut clip stays cut.
            expect(track('track-1')?.clips.map((clip) => clip.id)).toEqual(['clip-sibling']);
            expect(readClipSatelliteEntry('clip-1').gainEnvelope).toBeNull();
        });

        it('cut: survives the Knead analysis seeding a state onto a sibling clip that had none', async () => {
            seedClipWithEnvelope();
            seedSiblingClip();
            kneadStore.set({ ...defaultKneadState });
            await run({ type: 'cutClip' });
            expect(track('track-1')?.clips[0]?.kneadState).toBeUndefined();

            // Not an authored edit. `ClipView` mounts one `KneadEditor` for whatever clip
            // the selection store names while the panel sits in pitch mode, and its
            // effect fires the pitch analysis for any clip with no blobs — so merely
            // clicking the next clip runs this. `dspAnalysis` ends in exactly this call,
            // and `updateClipKneadState` fills a seeded default for a clip that had no
            // state at all, so even a silent clip diverges from a snapshot that carried
            // none.
            updateClipKneadState('clip-sibling', (state) => ({ ...state, blobs: [] }));
            expect(track('track-1')?.clips[0]?.kneadState).toMatchObject({
                blobs: [],
                retuneSpeedMs: 25,
                humanizePercent: 40,
            });

            await undo();

            // The decisive assertion: the undo goes through. A guard comparing an absent
            // snapshot value against that seeded default refuses here, `undoImpl` leaves
            // the conflicted entry on `past` and reports nothing, and undo is dead for
            // the session with every older edit stranded beneath it.
            expect(track('track-1')?.clips.map((clip) => clip.id)).toEqual(['clip-1', 'clip-sibling']);
            expect(readClipSatelliteEntry('clip-1').gainEnvelope).toMatchObject({ enabled: true });
            // And the restore does not write the snapshot's absence over the live value:
            // the field the guard declined to compare is the field the write leaves alone.
            expect(track('track-1')?.clips.find((clip) => clip.id === 'clip-sibling')?.kneadState).toMatchObject({
                blobs: [],
                retuneSpeedMs: 25,
                humanizePercent: 40,
            });
        });

        it('cut: conflicts rather than reverting a take lane a collaborator renamed', async () => {
            seedClipWithEnvelope();
            await run({ type: 'cutClip' });

            // `renameTrackAlternative` is an ordinary undoable action writing exactly this
            // field, and the cut's snapshot carries the whole lane including the old name.
            divergeTrack('track-1', { alternatives: [{ id: 'alt-1', name: 'Comp B', clips: [] }] });

            await undo();

            // The decisive assertion: the restore replaces `alternatives` wholesale, so a
            // guard blind to `name` hands back "Alternative 1", reports the restore as
            // written, and propagates the revert through the CRDT.
            expect(track('track-1')?.alternatives).toEqual([{ id: 'alt-1', name: 'Comp B', clips: [] }]);
            expect(track('track-1')?.clips).toEqual([]);
        });

        it('cut: conflicts rather than reverting a MIDI note edit on a clip that only shares the track', async () => {
            seedClipWithEnvelope();
            seedSiblingClip();
            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                ccByClipId: {},
                pitchBendByClipId: {},
                notesByClipId: {
                    'clip-sibling': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                },
            });

            await run({ type: 'cutClip' });

            // A note edit on the sibling — an ordinary piano-roll drag, on a clip the cut
            // never touched.
            midiStore.set({
                ...midiStore.value!,
                notesByClipId: {
                    'clip-sibling': [{ id: 'note-1', pitch: 67, startBeat: 0, duration: 1, velocity: 100 }],
                },
            });

            await undo();

            // The decisive assertion: `captureTrackClipStates` snapshots MIDI for *every*
            // clip id on the track, and `restoreMidiClipData` replaces a clip's whole note
            // array. With no comparator over those snapshot keys the cut's undo reverts
            // the sibling's note to pitch 60 and reports the restore as written.
            expect(midiStore.value?.notesByClipId['clip-sibling']).toEqual([
                { id: 'note-1', pitch: 67, startBeat: 0, duration: 1, velocity: 100 },
            ]);
            expect(track('track-1')?.clips.map((clip) => clip.id)).toEqual(['clip-sibling']);
        });

        it('cut: conflicts rather than clobbering an edit inside a non-active alternative', async () => {
            seedClipWithEnvelope();
            await run({ type: 'cutClip' });

            // An alternative the user is not looking at: its clips never appear in
            // `track.clips`, so a clip-id-sequence guard is blind to every edit in it
            // while the restore replaces the whole `alternatives` array.
            const alternatives = [
                { id: 'alt-1', name: 'Alternative 1', clips: [] },
                {
                    id: 'alt-2',
                    name: 'Alternative 2',
                    clips: [ClipDummy.create({ id: 'clip-in-alt', trackId: 'track-1' })],
                },
            ];
            divergeTrack('track-1', { alternatives });

            await undo();

            expect(track('track-1')?.alternatives).toEqual(alternatives);
            expect(track('track-1')?.clips).toEqual([]);
        });

        it('flatten: gives back the device chain, the track kind and the frozen take', async () => {
            const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1', startBeat: 0, endBeat: 4 });
            const devices = [
                { id: 'device-1', type: 'instrument', name: 'Synth', parameterValues: {}, bypassed: false },
                { id: 'device-2', type: 'effect', name: 'Reverb', parameterValues: {}, bypassed: false },
            ];
            const freezeState = { status: 'frozen' as const, freezeId: 'freeze-1', frozenBufferId: 'buffer-1' };
            divergeTrack('track-1', {
                kind: 'midi',
                clips: [clip],
                devices,
                frozen: true,
                frozenBufferId: 'buffer-1',
                freezeState,
            });

            await run({ type: 'flattenTrack', payload: { trackId: 'track-1' } });
            expect(track('track-1')).toMatchObject({
                kind: 'audio',
                devices: [],
                frozen: false,
                freezeState: { status: 'unfrozen' },
            });
            expect(track('track-1')?.clips).toHaveLength(1);
            const flattenedClip = track('track-1')!.clips[0]!;

            await undo();
            // The decisive assertion: an inverse carrying only `clips` hands back the
            // MIDI clips on an audio track with no instrument, no plugins and the frozen
            // take gone — a state the musician never authored.
            expect(track('track-1')).toMatchObject({
                kind: 'midi',
                devices,
                frozen: true,
                frozenBufferId: 'buffer-1',
                freezeState,
            });
            expect(track('track-1')?.clips).toEqual([clip]);

            await redo();
            expect(track('track-1')).toMatchObject({ kind: 'audio', devices: [], frozen: false });
            expect(track('track-1')?.clips).toEqual([flattenedClip]);
        });

        it('flatten: undo restores takes retired from a hidden alternative with their clips (#4518)', async () => {
            const activeClip = ClipDummy.create({ id: 'clip-b', trackId: 'track-1', startBeat: 0, endBeat: 4 });
            const hiddenClip = ClipDummy.create({ id: 'clip-a', trackId: 'track-1', startBeat: 0, endBeat: 4 });
            divergeTrack('track-1', {
                kind: 'midi',
                clips: [activeClip],
                frozen: true,
                frozenBufferId: 'buffer-1',
                freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'buffer-1' },
                activeAlternativeId: 'alt-1',
                alternatives: [
                    { id: 'alt-1', name: 'Alternative 1', clips: [activeClip] },
                    { id: 'alt-a', name: 'Alternative A', clips: [hiddenClip] },
                ],
            });
            // A take recorded while alt-a was showing still names its clip after the
            // switch back — `handleSwitchTrackAlternative` never touches take lanes.
            takeLaneStore.set({
                lanes: [
                    {
                        id: 'lane-1',
                        trackId: 'track-1',
                        takes: [
                            { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 4, selected: false },
                            { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 4, selected: true },
                        ],
                        activeCompRegions: [],
                    },
                ],
            });

            await run({ type: 'flattenTrack', payload: { trackId: 'track-1' } });
            // The flatten replaced both collections, so both takes retired.
            expect(takeLaneStore.value?.lanes ?? []).toEqual([]);

            await undo();
            expect(track('track-1')?.clips).toEqual([activeClip]);
            expect(track('track-1')?.alternatives.map((alternative) => alternative.id)).toEqual(['alt-1', 'alt-a']);
            // The decisive assertion: the hidden clip's take comes back with it — a
            // capture intersecting retiring ids with the active collection alone
            // retires take-a in the forward and never restores it here.
            const restoredLanes = takeLaneStore.value?.lanes ?? [];
            const restoredTakes = restoredLanes.flatMap((candidate) => candidate.takes);
            const restoredClipIds = restoredTakes.map((take) => take.clipId).sort();
            expect(restoredClipIds).toEqual(['clip-a', 'clip-b']);

            await redo();
            expect(track('track-1')?.clips.map((clip) => clip.id)).not.toContain('clip-b');
            // Redo re-retires what the forward retired — the hidden clip's take
            // included — rather than stranding it on a clip no track holds.
            const lanesAfterRedo = takeLaneStore.value?.lanes ?? [];
            const takesAfterRedo = lanesAfterRedo.flatMap((candidate) => candidate.takes);
            expect(takesAfterRedo).toEqual([]);
        });

        it("flatten: leaves a clip moved to another track alone though the active alternative's stale copy names it (#6665)", async () => {
            const heldClip = ClipDummy.create({
                id: 'clip-held',
                trackId: 'track-2',
                type: 'midi',
                startBeat: 0,
                endBeat: 4,
            });
            const movedClip = ClipDummy.create({
                id: 'clip-x',
                trackId: 'track-2',
                type: 'midi',
                startBeat: 4,
                endBeat: 8,
            });
            // Creating the alternative stored both clips in its copy; nothing refreshes
            // that copy when `clip-x` moves off the track below.
            divergeTrack('track-2', {
                clips: [heldClip, movedClip],
                frozen: true,
                frozenBufferId: 'buffer-1',
                freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'buffer-1' },
                activeAlternativeId: 'alt-1',
                alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [heldClip, movedClip] }],
            });
            const movedNotes = [{ id: 'note-x', pitch: 64, startBeat: 0, duration: 1, velocity: 100 }];
            midiStore.set({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: {
                    'clip-held': [{ id: 'note-held', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                    'clip-x': movedNotes,
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            const movedTakeLane = {
                id: 'lane-x',
                trackId: 'track-2',
                takes: [{ id: 'take-x', clipId: 'clip-x', name: 'X', startBeat: 4, endBeat: 8, selected: true }],
                activeCompRegions: [],
            };
            takeLaneStore.set({ lanes: [movedTakeLane] });
            notifyUserMock.mockClear();

            await run({ type: 'moveClip', payload: { clipId: 'clip-x', trackId: 'track-3', startBeat: 4 } });
            expect(track('track-3')?.clips.map((clip) => clip.id)).toEqual(['clip-x']);
            expect(track('track-2')?.alternatives[0]?.clips.map((clip) => clip.id)).toContain('clip-x');

            function expectMovedClipIntact(): void {
                expect(track('track-3')?.clips.map((clip) => clip.id)).toEqual(['clip-x']);
                expect(midiStore.value?.notesByClipId['clip-x']).toEqual(movedNotes);
                const takes = (takeLaneStore.value?.lanes ?? []).flatMap((lane) => lane.takes);
                expect(takes.map((take) => take.id)).toEqual(['take-x']);
            }

            await run({ type: 'flattenTrack', payload: { trackId: 'track-2' } });
            expect(track('track-2')?.kind).toBe('audio');
            expectMovedClipIntact();

            await undo();
            expect(track('track-2')?.clips.map((clip) => clip.id)).toEqual(['clip-held']);
            expectMovedClipIntact();

            await redo();
            expect(track('track-2')?.kind).toBe('audio');
            expectMovedClipIntact();

            await undo();
            expect(track('track-2')?.clips.map((clip) => clip.id)).toEqual(['clip-held']);
            expectMovedClipIntact();
            expect(notifyUserMock).not.toHaveBeenCalled();
        });

        it('consolidate: redo re-retires the replaced clip takes the undo restored (#4518)', async () => {
            const activeClip = ClipDummy.create({ id: 'clip-b', trackId: 'track-1', startBeat: 0, endBeat: 4 });
            const hiddenClip = ClipDummy.create({ id: 'clip-a', trackId: 'track-1', startBeat: 0, endBeat: 4 });
            divergeTrack('track-1', {
                kind: 'midi',
                clips: [activeClip],
                activeAlternativeId: 'alt-1',
                alternatives: [
                    { id: 'alt-1', name: 'Alternative 1', clips: [activeClip] },
                    { id: 'alt-a', name: 'Alternative A', clips: [hiddenClip] },
                ],
            });
            takeLaneStore.set({
                lanes: [
                    {
                        id: 'lane-1',
                        trackId: 'track-1',
                        takes: [
                            { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 4, selected: false },
                            { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 4, selected: true },
                        ],
                        activeCompRegions: [],
                    },
                ],
            });
            renderTrackOfflineMock.mockResolvedValue(createFakeAudioBuffer());

            await run({ type: 'consolidateAllTracks', payload: undefined });
            // The bounce replaces only the active collection: take-b retires, the
            // hidden alternative's clip and take survive.
            const bouncedClip = track('track-1')?.clips[0];
            expect(bouncedClip).toBeDefined();
            expect(bouncedClip?.id).not.toBe('clip-b');
            const lanesAfterForward = takeLaneStore.value?.lanes ?? [];
            const takesAfterForward = lanesAfterForward.flatMap((candidate) => candidate.takes);
            expect(takesAfterForward.map((take) => take.id)).toEqual(['take-a']);

            await undo();
            expect(track('track-1')?.clips).toEqual([activeClip]);
            const lanesAfterUndo = takeLaneStore.value?.lanes ?? [];
            const takesAfterUndo = lanesAfterUndo.flatMap((candidate) => candidate.takes);
            const undoneTakeIds = takesAfterUndo.map((take) => take.id).sort();
            expect(undoneTakeIds).toEqual(['take-a', 'take-b']);

            await redo();
            expect(track('track-1')?.clips).toEqual([bouncedClip]);
            // The decisive assertion: clip-b still sits in the untouched
            // active-alternative mirror, so a snapshot-universe diff sees it as
            // surviving and would leave take-b live — an orphan whose comp region
            // silences the rendered bounce. The redo must re-retire it anyway.
            expect(track('track-1')?.alternatives[0]?.clips).toEqual([activeClip]);
            const lanesAfterRedo = takeLaneStore.value?.lanes ?? [];
            const takesAfterRedo = lanesAfterRedo.flatMap((candidate) => candidate.takes);
            expect(takesAfterRedo.map((take) => take.id)).toEqual(['take-a']);
        });
    });

    describe('disableTrack', () => {
        it('round-trips the original disabled state through undo and redo', async () => {
            expect(track('track-1')?.disabled).toBe(false);

            await run({ type: 'disableTrack', payload: { trackId: 'track-1', disabled: true } });
            expect(track('track-1')?.disabled).toBe(true);

            await undo();
            expect(track('track-1')?.disabled).toBe(false);

            await redo();
            expect(track('track-1')?.disabled).toBe(true);
        });

        it('leaves an already-disabled track untouched instead of recording an inverse that enables it', async () => {
            divergeTrack('track-1', { disabled: true });

            await run({ type: 'disableTrack', payload: { trackId: 'track-1', disabled: true } });
            expect(track('track-1')?.disabled).toBe(true);

            // The forward action changed nothing, so undo must not change anything
            // either. Negating the payload would have enabled the track here.
            await undo();
            expect(track('track-1')?.disabled).toBe(true);
        });

        it('conflicts rather than silently consuming an undo whose disabled state a later edit reverted', async () => {
            await run({ type: 'disableTrack', payload: { trackId: 'track-1', disabled: true } });
            divergeTrack('track-1', { disabled: false });

            expect((await undo()).headConsumed).toBe(false);
            expect(track('track-1')?.disabled).toBe(false);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future ?? []).toEqual([]);
            expect(notifyUserMock).toHaveBeenCalledWith(
                'Cannot undo "Disable track": project state has changed',
                'warning'
            );

            // The conflicted entry stayed on past, so redo has nothing to re-apply and leaves
            // the live disabled state untouched.
            await redo();
            expect(track('track-1')?.disabled).toBe(false);
        });
    });

    describe('MIDI output routing', () => {
        beforeEach(() => {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: [...state.tracks, TrackDummy.create({ id: 'track-4', name: 'Bass', kind: 'midi' })],
            });
            notifyUserMock.mockClear();
        });

        it('round-trips a previously unrouted track through undo and redo', async () => {
            await run({ type: 'setMidiOutput', payload: { trackId: 'track-2', destinationTrackId: 'track-3' } });
            expect(track('track-2')?.midiOutputTrackId).toBe('track-3');

            await undo();
            expect(track('track-2')?.midiOutputTrackId).toBeNull();

            await redo();
            expect(track('track-2')?.midiOutputTrackId).toBe('track-3');
        });

        it('restores the exact prior destination when one was already routed', async () => {
            divergeTrack('track-2', { midiOutputTrackId: 'track-4' });

            await run({ type: 'setMidiOutput', payload: { trackId: 'track-2', destinationTrackId: 'track-3' } });
            expect(track('track-2')?.midiOutputTrackId).toBe('track-3');

            await undo();
            expect(track('track-2')?.midiOutputTrackId).toBe('track-4');
        });

        it('round-trips a cleared route through undo and redo', async () => {
            divergeTrack('track-2', { midiOutputTrackId: 'track-3' });

            await run({ type: 'clearMidiOutput', payload: { trackId: 'track-2' } });
            expect(track('track-2')?.midiOutputTrackId).toBeNull();

            await undo();
            expect(track('track-2')?.midiOutputTrackId).toBe('track-3');

            await redo();
            expect(track('track-2')?.midiOutputTrackId).toBeNull();
        });

        it('conflicts rather than overwriting a route changed after the set', async () => {
            await run({ type: 'setMidiOutput', payload: { trackId: 'track-2', destinationTrackId: 'track-3' } });
            divergeTrack('track-2', { midiOutputTrackId: 'track-4' });

            expect((await undo()).headConsumed).toBe(false);
            expect(track('track-2')?.midiOutputTrackId).toBe('track-4');
            expect(undoStore.value?.past).toHaveLength(1);
            expect(notifyUserMock).toHaveBeenCalledWith(
                'Cannot undo "Set MIDI Output": project state has changed',
                'warning'
            );
        });

        it('conflicts rather than silently consuming an undo whose routing already matches the replacement', async () => {
            await run({ type: 'setMidiOutput', payload: { trackId: 'track-2', destinationTrackId: 'track-3' } });
            divergeTrack('track-2', { midiOutputTrackId: null });

            expect((await undo()).headConsumed).toBe(false);
            expect(track('track-2')?.midiOutputTrackId).toBeNull();
            expect(undoStore.value?.past).toHaveLength(1);
            expect(notifyUserMock).toHaveBeenCalledWith(
                'Cannot undo "Set MIDI Output": project state has changed',
                'warning'
            );
        });

        it('conflicts rather than overwriting a route set again after the clear', async () => {
            divergeTrack('track-2', { midiOutputTrackId: 'track-3' });
            await run({ type: 'clearMidiOutput', payload: { trackId: 'track-2' } });
            divergeTrack('track-2', { midiOutputTrackId: 'track-4' });

            expect((await undo()).headConsumed).toBe(false);
            expect(track('track-2')?.midiOutputTrackId).toBe('track-4');
            expect(undoStore.value?.past).toHaveLength(1);
            expect(notifyUserMock).toHaveBeenCalledWith(
                'Cannot undo "Clear MIDI Output": project state has changed',
                'warning'
            );
        });
    });

    describe('setTrackInput', () => {
        it('round-trips the original input through undo and redo', async () => {
            divergeTrack('track-1', { inputId: 'input-a' });

            await run({ type: 'setTrackInput', payload: { trackId: 'track-1', inputId: 'input-b' } });
            expect(track('track-1')?.inputId).toBe('input-b');

            await undo();
            expect(track('track-1')?.inputId).toBe('input-a');

            await redo();
            expect(track('track-1')?.inputId).toBe('input-b');
        });

        it('conflicts rather than overwriting an input changed after the action', async () => {
            await run({ type: 'setTrackInput', payload: { trackId: 'track-1', inputId: 'input-b' } });
            divergeTrack('track-1', { inputId: 'input-c' });

            await undo();

            expect(track('track-1')?.inputId).toBe('input-c');
        });
    });

    describe('toggleSoloSafe', () => {
        it('round-trips the original solo-safe state through undo and redo', async () => {
            expect(track('track-1')?.soloSafe).toBe(false);

            await run({ type: 'toggleSoloSafe', payload: { trackId: 'track-1' } });
            expect(track('track-1')?.soloSafe).toBe(true);

            await undo();
            expect(track('track-1')?.soloSafe).toBe(false);

            await redo();
            expect(track('track-1')?.soloSafe).toBe(true);
        });

        it('conflicts rather than flipping a solo-safe state changed after the toggle', async () => {
            await run({ type: 'toggleSoloSafe', payload: { trackId: 'track-1' } });
            divergeTrack('track-1', { soloSafe: false });

            await undo();

            // A second toggle would have flipped this back to `true`, undoing a change
            // the original action never made.
            expect(track('track-1')?.soloSafe).toBe(false);
        });
    });

    describe('unfreezeTrack', () => {
        const frozenState = {
            frozen: true,
            frozenBufferId: 'freeze-buffer-1',
            freezeState: {
                status: 'frozen' as const,
                freezeId: 'freeze-1',
                frozenBufferId: 'freeze-buffer-1',
                sourceContentHash: 'hash-1',
                compensationSeconds: 0.125,
                renderSettings: {
                    sampleRate: 48000,
                    bitDepth: 32,
                    channelCount: 2,
                    tailLengthSeconds: 1.5,
                    bakeVersion: 1,
                },
                renderedAt: 1700000000000,
            },
        };

        it('restores the exact prior take, not a re-render, through undo and redo', async () => {
            divergeTrack('track-1', frozenState);

            await run({ type: 'unfreezeTrack', payload: { trackId: 'track-1' } });
            expect(track('track-1')).toMatchObject({ frozen: false, freezeState: { status: 'unfrozen' } });

            await undo();
            // Every field the take carries comes back — a re-freeze would have minted a
            // new buffer id and lost the pinned compensation and render settings.
            expect(track('track-1')).toMatchObject(frozenState);

            await redo();
            expect(track('track-1')).toMatchObject({ frozen: false, freezeState: { status: 'unfrozen' } });
        });

        it('preserves a stale pre-unfreeze state rather than collapsing it to unfrozen', async () => {
            divergeTrack('track-1', {
                frozen: true,
                frozenBufferId: 'freeze-buffer-2',
                freezeState: { status: 'stale', freezeId: 'freeze-2', frozenBufferId: 'freeze-buffer-2' },
            });

            await run({ type: 'unfreezeTrack', payload: { trackId: 'track-1' } });
            await undo();

            expect(track('track-1')).toMatchObject({
                frozen: true,
                frozenBufferId: 'freeze-buffer-2',
                freezeState: { status: 'stale', freezeId: 'freeze-2' },
            });
        });

        it('records no undo entry for an already-unfrozen track', async () => {
            await run({ type: 'unfreezeTrack', payload: { trackId: 'track-1' } });
            divergeTrack('track-1', frozenState);

            // The forward action was a no-op, so there is nothing to undo; without the
            // handler reporting that, undo would have unfrozen the take just applied.
            await undo();

            expect(track('track-1')).toMatchObject({ frozen: true, freezeState: { status: 'frozen' } });
        });

        const reFrozenState = {
            frozen: true,
            frozenBufferId: 'freeze-buffer-9',
            freezeState: { status: 'frozen' as const, freezeId: 'freeze-9', frozenBufferId: 'freeze-buffer-9' },
        };

        it('conflicts rather than overwriting a take re-frozen after the unfreeze, and reverts nothing', async () => {
            // Manual `soloTrack` stays intentionally unflagged (`soloTrack.ts`), whereas
            // `disableTrack` now unwinds through conflict-capable `restoreTrackDisabled` (#2881).
            await run({ type: 'soloTrack', payload: { trackId: 'track-1', soloed: true } });
            divergeTrack('track-1', frozenState);
            await run({ type: 'unfreezeTrack', payload: { trackId: 'track-1' } });
            divergeTrack('track-1', reFrozenState);

            notifyUserMock.mockClear();

            await undo();

            // The take a collaborator re-froze after the unfreeze stands: the inverse
            // writes nothing and the user is told which edit could not be undone.
            expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Cannot undo'), 'warning');
            expect(track('track-1')).toMatchObject({
                frozenBufferId: 'freeze-buffer-9',
                freezeState: { freezeId: 'freeze-9' },
            });

            // The older manual `soloTrack` edit is not reverted in its place. Reaching past
            // a blocked entry means replaying an inverse that may not be able to refuse
            // a write against the diverged document, which would clobber the very change
            // that caused the conflict. The history beneath stays blocked while the
            // divergence stands; see #2881.
            expect(track('track-1')?.soloed).toBe(true);

            // Retrying while the divergence stands does not skip the failed inverse
            // either: the conflicted entry stays at the top of history for retry.
            await undo();
            expect(track('track-1')?.soloed).toBe(true);
        });

        it('keeps a conflicted entry undoable once the divergence that blocked it is gone', async () => {
            divergeTrack('track-1', frozenState);
            await run({ type: 'unfreezeTrack', payload: { trackId: 'track-1' } });
            const unfrozen = {
                frozen: track('track-1')!.frozen,
                frozenBufferId: track('track-1')!.frozenBufferId,
                freezeState: track('track-1')!.freezeState,
            };
            divergeTrack('track-1', reFrozenState);

            await undo();
            expect(track('track-1')).toMatchObject({ freezeState: { freezeId: 'freeze-9' } });

            // The collaborator drops their re-freeze, so the snapshot the inverse guards
            // on matches again.
            divergeTrack('track-1', unfrozen);

            // The decisive assertion: reporting the conflict must not discard the entry.
            // Dropping it would make the unfreeze permanently un-undoable even once the
            // state it guards on came back.
            await undo();
            expect(track('track-1')).toMatchObject(frozenState);
        });
    });
});
