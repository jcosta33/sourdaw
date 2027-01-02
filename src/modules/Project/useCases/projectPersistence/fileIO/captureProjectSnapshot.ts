import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import {
    adjustmentLayerStore,
    gainEnvelopeStore,
    markerStore,
    mixerSnapshotStore,
    takeLaneStore,
    trackStore,
    warpStateStore,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { captureProjectRevision, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import {
    chordTrackStore,
    defaultChordTrackState,
    defaultGrooveTemplateState,
    grooveTemplateStore,
    midiStore,
} from '#/modules/MIDI/stores';
import { readPersistedClapAuxReturn, sidechainStore } from '#/modules/Routing/stores';
import { getAllSidechainRoutes } from '#/modules/Routing/useCases';
import { tempoMapStore, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { readCommittedLoopStation, type CommittedLoopStation } from '#/utils/loopStationProjectData';

import {
    CANONICAL_PROJECT_ID_VERSION,
    PAIRED_CLAP_RETURNS_PROJECT_VERSION,
    isCanonicalProjectId,
    type ProjectData,
} from '../../../models/ProjectData';
import { setlistProjection } from '../../../ports/setlistProjection';
import {
    arrangementStore,
    type ArrangementSnapshot,
    type ArrangementStoreState,
} from '../../../stores/arrangementStore';
import { projectStore } from '../../../stores/projectStore';
import { takeSnapshot } from '../../arrangement/takeSnapshot';

import { cvGateProjection } from './cvGateProjection';
import { midiLearnProjection } from './midiLearnProjection';
import { rackProcessorReader } from './rackProcessorReader';
import { serializeArrangementTracks } from './serializeArrangementTracks';
import { serializeProjectGrooves } from './serializeProjectGrooves';
import { serializeProjectMidi } from './serializeProjectMidi';

/**
 * Yeast device ids on a set of tracks, in track order — one rack per id.
 * Takes the rows structurally with `devices` optional: the arrangement
 * sanitizer accepts minimal track rows without them, and a row without
 * devices simply owns no Yeast rack.
 */
function collectYeastDeviceIds(
    trackList: readonly { devices?: readonly { id: string; type: string }[] }[]
): Set<string> {
    const ids = new Set<string>();
    for (const track of trackList) {
        for (const device of track.devices ?? []) {
            if (isMidiTransformDevice(device.type)) {
                ids.add(device.id);
            }
        }
    }
    return ids;
}

function collectClipAudioBufferIds(
    clip: {
        audioBufferId?: string;
        originalAudioBufferId?: string;
        denoisedAudioBufferId?: string;
    },
    ids: Set<string>
): void {
    if (clip.audioBufferId) {
        ids.add(clip.audioBufferId);
    }
    if (clip.originalAudioBufferId) {
        ids.add(clip.originalAudioBufferId);
    }
    if (clip.denoisedAudioBufferId) {
        ids.add(clip.denoisedAudioBufferId);
    }
}

/** Collect every audioBufferId (clips + frozen buffers + track alternatives)
 * referenced by a TrackStoreState so the export can embed the raw PCM. */
function collectBufferIds(trackState: TrackStoreState | null | undefined): Set<string> {
    const ids = new Set<string>();
    for (const track of trackState?.tracks ?? []) {
        const frozenBufferId = track.freezeState.frozenBufferId ?? track.frozenBufferId;
        if (frozenBufferId) {
            ids.add(frozenBufferId);
        }
        for (const clip of track.clips) {
            collectClipAudioBufferIds(clip, ids);
        }
        for (const alt of track.alternatives) {
            for (const clip of alt.clips) {
                collectClipAudioBufferIds(clip, ids);
            }
        }
    }
    return ids;
}

function collectFrozenBufferIds(trackState: TrackStoreState | null | undefined): Set<string> {
    const ids = new Set<string>();
    for (const track of trackState?.tracks ?? []) {
        const frozenBufferId = track.freezeState.frozenBufferId ?? track.frozenBufferId;
        if (frozenBufferId) {
            ids.add(frozenBufferId);
        }
    }
    return ids;
}

function collectOrdinaryBufferIds(trackState: TrackStoreState | null | undefined): Set<string> {
    const ids = new Set<string>();
    for (const track of trackState?.tracks ?? []) {
        for (const clip of [...track.clips, ...track.alternatives.flatMap((alternative) => alternative.clips)]) {
            collectClipAudioBufferIds(clip, ids);
        }
    }
    return ids;
}

/** The whole project as read in one synchronous step, without audio. `data` is
 * detached from the live stores so no later write can reach it. */
export type ProjectSnapshot = {
    data: ProjectData;
    snapshotRevision: string;
    /** Every buffer id the snapshot references, current state and every arrangement. */
    audioBufferIds: readonly string[];
    /** Ids only a frozen track references; their packed audio belongs to this project. */
    freezeOnlyBufferIds: readonly string[];
};

type CaptureProjectSnapshotInput = {
    /** Save supplies the committed arrangement and timestamp revision. */
    preparedRevision?: string;
    /** Read the active arrangement from the live stores without writing them. */
    readLiveActiveArrangement?: boolean;
};

/** The live stores a snapshot cannot be built without, as read together. */
type ProjectSources = {
    tracks: TrackStoreState;
    transport: NonNullable<typeof transportStore.value>;
    automation: NonNullable<typeof automationStore.value>;
    midi: NonNullable<typeof midiStore.value>;
    project: NonNullable<typeof projectStore.value>;
    arrState: ArrangementStoreState;
};

function readSnapshotSources(): ProjectSources | null {
    const tracks = trackStore.value;
    const transport = transportStore.value;
    const automation = automationStore.value;
    const midi = midiStore.value;
    const project = projectStore.value;
    const arrState = arrangementStore.value;
    if (
        !tracks ||
        !transport ||
        !automation ||
        !midi ||
        !project ||
        !arrState ||
        project.identityMigrationPending ||
        !isCanonicalProjectId(project.projectId)
    ) {
        return null;
    }
    return { tracks, transport, automation, midi, project, arrState };
}

/**
 * The arrangement list as the file holds it. Save has already synced the active
 * entry into the document; a pre-save read (or the export) gets it straight
 * from the live stores here, without writing them.
 */
function readArrangements(
    state: ArrangementStoreState,
    readLiveActiveArrangement: boolean
): ArrangementStoreState['arrangements'] {
    if (!readLiveActiveArrangement) {
        return state.arrangements;
    }
    return state.arrangements.map((arrangement) => {
        if (arrangement.id === state.activeArrangementId) {
            return takeSnapshot(arrangement.id, arrangement.name);
        }
        return arrangement;
    });
}

function snapshotUpdatedAt(preparedRevision: string | undefined, updatedAt: number): number {
    if (preparedRevision === undefined) {
        return Date.now();
    }
    return updatedAt;
}

function readVcaTracksMigratedFlag(arrState: { vcaTracksMigrated?: boolean }): true | undefined {
    return arrState.vcaTracksMigrated === true ? true : undefined;
}

function serializeProjectRouting(): Pick<
    ProjectData,
    'version' | 'sidechainRoutes' | 'clapDetectorRoute' | 'vst3DetectorRoute' | 'clapAuxReturn'
> {
    const sidechainRoutes = getAllSidechainRoutes();
    const clapDetectorRoute = sidechainStore.value?.clapDetectorRoute;
    const vst3DetectorRoute = sidechainStore.value?.vst3DetectorRoute;
    const clapAuxReturn = readPersistedClapAuxReturn();
    return {
        version: Array.isArray(clapAuxReturn) ? PAIRED_CLAP_RETURNS_PROJECT_VERSION : CANONICAL_PROJECT_ID_VERSION,
        sidechainRoutes,
        clapDetectorRoute,
        vst3DetectorRoute,
        clapAuxReturn,
    };
}

/** Collect all audioBufferIds referenced by the project (current track state
 * and every arrangement, including non-active ones). */
function collectReferencedBufferIds(
    tracks: TrackStoreState,
    arrangements: ArrangementStoreState['arrangements'],
    loopStation: CommittedLoopStation
): Pick<ProjectSnapshot, 'audioBufferIds' | 'freezeOnlyBufferIds'> {
    const allBufferIds = new Set<string>();
    const frozenBufferIds = new Set<string>();
    const ordinaryBufferIds = new Set<string>();
    for (const id of collectBufferIds(tracks)) {
        allBufferIds.add(id);
    }
    for (const id of collectFrozenBufferIds(tracks)) {
        frozenBufferIds.add(id);
    }
    for (const id of collectOrdinaryBufferIds(tracks)) {
        ordinaryBufferIds.add(id);
    }
    for (const arr of arrangements) {
        for (const id of collectBufferIds(arr.tracks)) {
            allBufferIds.add(id);
        }
        for (const id of collectFrozenBufferIds(arr.tracks)) {
            frozenBufferIds.add(id);
        }
        for (const id of collectOrdinaryBufferIds(arr.tracks)) {
            ordinaryBufferIds.add(id);
        }
    }
    for (const slot of loopStation.slots) {
        allBufferIds.add(slot.audioBufferId);
        ordinaryBufferIds.add(slot.audioBufferId);
    }
    return {
        audioBufferIds: [...allBufferIds],
        freezeOnlyBufferIds: Array.from(frozenBufferIds).filter((id) => !ordinaryBufferIds.has(id)),
    };
}

function readCommittedLoopMedia(loopStation: CommittedLoopStation): Pick<ProjectData, 'loopStation'> {
    return loopStation.slots.length > 0 ? { loopStation } : {};
}

/** Every Yeast device's rack, from the live arrangement AND every stored
 * arrangement — a device in a non-active arrangement owns its rack too.
 * Rack state is per device instance (issue #2422), so writing only the
 * active device's rack would silently drop every other rack from the file.
 * The section is omitted when no rack holds a processor. */
function readYeastRacks(
    tracks: TrackStoreState,
    arrangements: ArrangementStoreState['arrangements']
): ProjectData['yeast'] {
    const yeastDeviceIds = new Set<string>();
    for (const device of collectYeastDeviceIds(tracks.tracks)) {
        yeastDeviceIds.add(device);
    }
    for (const arrangement of arrangements) {
        for (const device of collectYeastDeviceIds(arrangement.tracks.tracks)) {
            yeastDeviceIds.add(device);
        }
    }
    const racks: NonNullable<ProjectData['yeast']> = { racks: {} };
    for (const deviceId of yeastDeviceIds) {
        racks.racks[deviceId] = {
            processors: structuredClone(rackProcessorReader.read('buildProjectData').readProcessors(deviceId)),
        };
    }
    if (Object.values(racks.racks).some((rack) => rack.processors.length > 0)) {
        return racks;
    }
    return undefined;
}

function readCvGate(): ProjectData['cvGate'] {
    const liveCvGate = cvGateProjection.read('buildProjectData').readCvGate();
    if (liveCvGate) {
        return structuredClone(liveCvGate);
    }
    return undefined;
}

/** The CRDT slot's durable projection verbatim: `toCrdt` keeps exactly these
 * two fields, so the named-project JSON carries the same truth the document
 * does and the three JSON-rebuild routes lose nothing (#4600). */
function readMidiLearn(): ProjectData['midiLearn'] {
    const liveMidiLearn = midiLearnProjection.read('buildProjectData').readMidiLearn();
    if (!liveMidiLearn) {
        return undefined;
    }
    return {
        mappingsSchemaVersion: liveMidiLearn.mappingsSchemaVersion,
        mappings: structuredClone(liveMidiLearn.mappings),
    };
}

function readSetlist(): ProjectData['setlist'] {
    const liveSetlist = setlistProjection.read('buildProjectData').readSetlist();
    if (!liveSetlist) {
        return undefined;
    }
    return {
        name: liveSetlist.name,
        items: structuredClone(liveSetlist.items),
        autoAdvance: liveSetlist.autoAdvance,
        countInBars: liveSetlist.countInBars,
    };
}

function readGainEnvelopes(): ProjectData['gainEnvelopes'] {
    return Object.values(gainEnvelopeStore.value?.envelopes ?? {}).map((envelope) => structuredClone(envelope));
}

function readWarpStates(): ProjectData['warpStates'] {
    return Object.entries(warpStateStore.value?.states ?? {}).map(([clipId, state]) =>
        structuredClone({ clipId, ...state })
    );
}

function readModulation(): ProjectData['modulation'] {
    return { modulators: structuredClone(modulationStore.value?.modulators ?? []) };
}

function readChordTrack(): ProjectData['chordTrack'] {
    return structuredClone(chordTrackStore.value ?? defaultChordTrackState);
}

function readGrooves(): ProjectData['grooves'] {
    return serializeProjectGrooves(grooveTemplateStore.value ?? defaultGrooveTemplateState);
}

function readMixerSnapshots(): NonNullable<ProjectData['mixerSnapshots']> {
    return mixerSnapshotStore.value ?? { snapshots: [] };
}

function readTempoMap(): ProjectData['tempoMap'] {
    return tempoMapStore.value ?? undefined;
}

function readTimeSignatureMap(): ProjectData['timeSignatureMap'] {
    return timeSignatureMapStore.value ?? undefined;
}

function readMarkerName(message: { name?: string; label?: string }): string {
    return message.name || message.label || 'Untitled';
}

function readMarkers(): ProjectData['markers'] {
    return (markerStore.value?.markers || []).map((message) => ({
        id: message.id,
        beat: message.beat,
        name: readMarkerName(message),
        color: message.color,
    }));
}

function readTakeLanes(): ProjectData['takeLanes'] {
    return takeLaneStore.value ?? undefined;
}

function readAdjustmentLayers(): ProjectData['adjustmentLayers'] {
    return { layers: adjustmentLayerStore.value?.layers ?? [] };
}

function serializeStoredArrangement(snapshot: ArrangementSnapshot): NonNullable<ProjectData['arrangements']>[number] {
    const snapshotMidi: Parameters<typeof serializeProjectMidi>[0] = {
        notesByClipId: snapshot.midi.notesByClipId,
        ccByClipId: snapshot.midi.ccByClipId,
        pitchBendByClipId: snapshot.midi.pitchBendByClipId,
    };
    // Per-arrangement stamp, so every arrangement keeps its own coordinate
    // format the way the top-level midi block does.
    if (snapshot.midi.noteCoordinateFormat !== undefined) {
        snapshotMidi.noteCoordinateFormat = snapshot.midi.noteCoordinateFormat;
    }
    return {
        ...snapshot,
        tracks: {
            ...snapshot.tracks,
            tracks: serializeArrangementTracks(snapshot.tracks.tracks, snapshot.midi.notesByClipId),
        },
        midi: serializeProjectMidi(snapshotMidi),
    };
}

function serializeProjectData(
    sources: ProjectSources,
    arrangements: ArrangementStoreState['arrangements'],
    preparedRevision: string | undefined,
    loopStation: CommittedLoopStation
): ProjectData {
    const { tracks, transport, automation, midi, project, arrState } = sources;
    const { version, ...routing } = serializeProjectRouting();

    return {
        version,
        meta: {
            projectId: project.projectId,
            name: project.name,
            createdAt: project.createdAt,
            updatedAt: snapshotUpdatedAt(preparedRevision, project.updatedAt),
            keyRoot: project.keyRoot,
            scaleName: project.scaleName,
            tuning: project.tuning,
            panLawDb: project.panLawDb,
            productionBrief: structuredClone(project.productionBrief),
        },
        transport: {
            tempo: transport.tempo,
            timeSignatureNumerator: transport.timeSignatureNumerator,
            timeSignatureDenominator: transport.timeSignatureDenominator,
            loopStart: transport.loopStart,
            loopEnd: transport.loopEnd,
            isLooping: transport.isLooping,
            metronomeEnabled: transport.metronomeEnabled,
            metronomeVolume: transport.metronomeVolume,
            punchInEnabled: transport.punchInEnabled,
            punchInBeat: transport.punchInBeat,
            punchOutBeat: transport.punchOutBeat,
            countInEnabled: transport.countInEnabled,
            countInBars: transport.countInBars,
            preRollEnabled: transport.preRollEnabled,
            preRollBars: transport.preRollBars,
            masterGain: transport.masterGain,
        },
        arrangement: {
            // Map runtime arrangement clips (audioBufferId/audioOffsetBeats) onto
            // the serialized clip shape (bufferId/sampleStartBeat) and fold each
            // clip's MIDI notes inline from the MIDI store, so the import side's
            // bufferId lookup resolves and notes survive the round-trip.
            tracks: serializeArrangementTracks(tracks.tracks, midi.notesByClipId),
        },
        automation,
        // Dead field, kept only because `ProjectData.mixer` still requires it.
        // Nothing reads it back — see the field's own note in `ProjectData` for
        // what blocks the deletion. The real master gain is `transport.masterGain`
        // above, and buses are `kind: 'bus'` rows in `arrangement.tracks`.
        mixer: {
            master: { gain: 0.8, pan: 0 },
            buses: [],
        },
        vcaTracksMigrated: readVcaTracksMigratedFlag(arrState),
        gainEnvelopes: readGainEnvelopes(),
        warpStates: readWarpStates(),
        modulation: readModulation(),
        cvGate: readCvGate(),
        midi: serializeProjectMidi(midi),
        chordTrack: readChordTrack(),
        grooves: readGrooves(),
        mixerSnapshots: readMixerSnapshots(),
        yeast: readYeastRacks(tracks, arrangements),
        tempoMap: readTempoMap(),
        timeSignatureMap: readTimeSignatureMap(),
        markers: readMarkers(),
        midiLearn: readMidiLearn(),
        setlist: readSetlist(),
        ...readCommittedLoopMedia(loopStation),
        takeLanes: readTakeLanes(),
        ...routing,
        arrangements: arrangements.map(serializeStoredArrangement),
        activeArrangementId: arrState.activeArrangementId,
        audioBuffers: undefined,
        adjustmentLayers: readAdjustmentLayers(),
        history: { checkpoints: [] },
    };
}

/**
 * Read the live module stores into the canonical {@link ProjectData} shape in
 * one synchronous turn. The result is detached from the live stores, so edits,
 * saves and synced changes made afterwards neither change nor reach it.
 *
 * Returns `null` when a required store is unpopulated, the project identity is
 * not settled, repair is required, or (with a prepared revision) the current
 * revision has already moved off it.
 */
export function captureProjectSnapshot({
    preparedRevision,
    readLiveActiveArrangement = true,
}: CaptureProjectSnapshotInput = {}): ProjectSnapshot | null {
    if (agentProjectRepairStateStore.value !== null) {
        return null;
    }
    flushAutomergeStorageWrites();
    const snapshotRevision = captureProjectRevision();
    if (preparedRevision !== undefined && snapshotRevision !== preparedRevision) {
        return null;
    }

    const sources = readSnapshotSources();
    if (!sources) {
        return null;
    }

    const arrangements = readArrangements(sources.arrState, readLiveActiveArrangement);
    const loopStation = readCommittedLoopStation(getCrdtDoc(DOC_PREFIX_ROOT)?.loopStation);
    const bufferIds = collectReferencedBufferIds(sources.tracks, arrangements, loopStation);
    const data = serializeProjectData(sources, arrangements, preparedRevision, loopStation);
    return {
        data: structuredClone(data),
        snapshotRevision,
        audioBufferIds: bufferIds.audioBufferIds,
        freezeOnlyBufferIds: bufferIds.freezeOnlyBufferIds,
    };
}
