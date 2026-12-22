import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import {
    adjustmentLayerStore,
    gainEnvelopeStore,
    markerStore,
    takeLaneStore,
    trackStore,
    vcaGroupStore,
    warpStateStore,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import { isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import {
    chordTrackStore,
    defaultChordTrackState,
    defaultGrooveTemplateState,
    grooveTemplateStore,
    midiStore,
} from '#/modules/MIDI/stores';
import { readPersistedClapAuxReturn } from '#/modules/Routing/stores';
import { getAllSidechainRoutes } from '#/modules/Routing/useCases';
import { tempoMapStore, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';

import {
    CANONICAL_PROJECT_ID_VERSION,
    PAIRED_CLAP_RETURNS_PROJECT_VERSION,
    isCanonicalProjectId,
    type ProjectData,
    type ProjectExportedAudioBuffer,
} from '../../../models/ProjectData';
import { arrangementStore, type ArrangementStoreState } from '../../../stores/arrangementStore';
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

/** Collect every audioBufferId (clips + frozen buffers + track alternatives)
 * referenced by a TrackStoreState so the export can embed the raw PCM. */
function collectBufferIds(trackState: TrackStoreState | null | undefined): Set<string> {
    const ids = new Set<string>();
    for (const track of trackState?.tracks ?? []) {
        if (track.freezeState.frozenBufferId) {
            ids.add(track.freezeState.frozenBufferId);
        }
        for (const clip of track.clips) {
            if (clip.audioBufferId) {
                ids.add(clip.audioBufferId);
            }
        }
        for (const alt of track.alternatives) {
            for (const clip of alt.clips) {
                if (clip.audioBufferId) {
                    ids.add(clip.audioBufferId);
                }
            }
        }
    }
    return ids;
}

function collectFrozenBufferIds(trackState: TrackStoreState | null | undefined): Set<string> {
    const ids = new Set<string>();
    for (const track of trackState?.tracks ?? []) {
        if (track.freezeState.frozenBufferId) {
            ids.add(track.freezeState.frozenBufferId);
        }
    }
    return ids;
}

function collectOrdinaryBufferIds(trackState: TrackStoreState | null | undefined): Set<string> {
    const ids = new Set<string>();
    for (const track of trackState?.tracks ?? []) {
        for (const clip of [...track.clips, ...track.alternatives.flatMap((alternative) => alternative.clips)]) {
            if (clip.audioBufferId) {
                ids.add(clip.audioBufferId);
            }
        }
    }
    return ids;
}

/** Result of serializing the live project: the `ProjectData` snapshot, the
 * referenced audio ids that must remain durable, and the count that could not
 * be embedded. */
export type BuiltProjectData = {
    data: ProjectData;
    missingBufferCount: number;
    requiredAudioBufferIds: readonly string[];
    snapshotRevision: string;
};

/** The whole project as read in one synchronous step, without audio. `data`
 * still shares objects with the live stores: detach it before yielding. */
export type ProjectSnapshot = {
    data: ProjectData;
    snapshotRevision: string;
    audioBufferIds: readonly string[];
    /** Ids only a frozen track references; their packed audio belongs to this project. */
    freezeOnlyBufferIds: readonly string[];
};

export type ProjectSnapshotCapture =
    | { status: 'captured'; snapshot: ProjectSnapshot }
    | { status: 'refused'; reason: 'needs-repair' | 'not-ready' | 'changed' };

type BuildProjectDataInput = {
    /** A built project never carries audio; only the `.sourdaw` export packs it,
     * through `embedProjectAudio`. */
    includeAudioBuffers?: false;
    /** Save supplies the committed arrangement and timestamp revision. */
    preparedRevision?: string;
};

/** The arrangement list as the file holds it. Save has already synced the active
 * entry into the document; anyone else gets it read from the live stores here,
 * without writing the project. */
function readArrangements(
    state: ArrangementStoreState,
    preparedRevision: string | undefined
): ArrangementStoreState['arrangements'] {
    if (preparedRevision !== undefined) {
        return state.arrangements;
    }
    return state.arrangements.map((arrangement) =>
        arrangement.id === state.activeArrangementId ? takeSnapshot(arrangement.id, arrangement.name) : arrangement
    );
}

function snapshotUpdatedAt(preparedRevision: string | undefined, updatedAt: number): number {
    if (preparedRevision === undefined) {
        return Date.now();
    }
    return updatedAt;
}

function serializeProjectRouting(): Pick<ProjectData, 'version' | 'sidechainRoutes' | 'clapAuxReturn'> {
    const sidechainRoutes = getAllSidechainRoutes();
    const clapAuxReturn = readPersistedClapAuxReturn();
    return {
        version: Array.isArray(clapAuxReturn) ? PAIRED_CLAP_RETURNS_PROJECT_VERSION : CANONICAL_PROJECT_ID_VERSION,
        sidechainRoutes,
        clapAuxReturn,
    };
}

/**
 * Read the live module stores into the canonical {@link ProjectData} shape —
 * the single source of truth for the `.sourdaw` export *and* the per-project
 * flat-JSON save snapshot the recent-projects read path consumes, and exactly
 * the shape `hydrateModuleStoresFromProjectData` consumes.
 *
 * Synchronous on purpose: every section is read in one turn, so no edit can
 * land between two of them.
 */
export function captureProjectSnapshot(preparedRevision?: string): ProjectSnapshotCapture {
    if (agentProjectRepairStateStore.value !== null) {
        return { status: 'refused', reason: 'needs-repair' };
    }
    flushAutomergeStorageWrites();
    const snapshotRevision = captureProjectRevision();
    if (preparedRevision !== undefined && snapshotRevision !== preparedRevision) {
        return { status: 'refused', reason: 'changed' };
    }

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
        return { status: 'refused', reason: 'not-ready' };
    }
    const arrangements = readArrangements(arrState, preparedRevision);

    // Collect all audioBufferIds referenced by the project (current track state
    // and every arrangement, including non-active ones).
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
    // Every Yeast device's rack, from the live arrangement AND every stored
    // arrangement — a device in a non-active arrangement owns its rack too.
    // Rack state is per device instance (issue #2422), so writing only the
    // active device's rack would silently drop every other rack from the
    // file. The section is omitted when no rack holds a processor, matching
    // the pre-split file's omit-when-empty behaviour.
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
    let yeast: ProjectData['yeast'];
    if (Object.values(racks.racks).some((rack) => rack.processors.length > 0)) {
        yeast = racks;
    }

    let cvGateState: ProjectData['cvGate'];
    const liveCvGate = cvGateProjection.read('buildProjectData').readCvGate();
    if (liveCvGate) {
        cvGateState = structuredClone(liveCvGate);
    }

    // The CRDT slot's durable projection verbatim: `toCrdt` keeps exactly
    // these two fields, so the named-project JSON carries the same truth the
    // document does and the three JSON-rebuild routes lose nothing (#4600).
    const liveMidiLearn = midiLearnProjection.read('buildProjectData').readMidiLearn();
    const midiLearn: ProjectData['midiLearn'] | undefined = liveMidiLearn
        ? {
              mappingsSchemaVersion: liveMidiLearn.mappingsSchemaVersion,
              mappings: structuredClone(liveMidiLearn.mappings),
          }
        : undefined;

    const { version, ...routing } = serializeProjectRouting();
    const data: ProjectData = {
        version,
        meta: {
            projectId: project.projectId,
            name: project.name,
            createdAt: project.createdAt,
            updatedAt: snapshotUpdatedAt(preparedRevision, project.updatedAt),
            keyRoot: project.keyRoot,
            scaleName: project.scaleName,
            tuning: project.tuning,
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
        // A VCA master is a gain the mixer applies but no track carries: tracks
        // persist only their `vcaGroupId`, so without the group rows themselves
        // every member comes back at `deriveVcaMultiplier`'s unity fallback and
        // the submix reopens louder than it was saved — in playback and in the
        // bounce alike.
        vcaGroups: structuredClone(vcaGroupStore.value?.groups ?? []),
        gainEnvelopes: Object.values(gainEnvelopeStore.value?.envelopes ?? {}).map((envelope) =>
            structuredClone(envelope)
        ),
        warpStates: Object.entries(warpStateStore.value?.states ?? {}).map(([clipId, state]) =>
            structuredClone({ clipId, ...state })
        ),
        modulation: { modulators: structuredClone(modulationStore.value?.modulators ?? []) },
        cvGate: cvGateState,
        midi: serializeProjectMidi(midi),
        chordTrack: structuredClone(chordTrackStore.value ?? defaultChordTrackState),
        grooves: serializeProjectGrooves(grooveTemplateStore.value ?? defaultGrooveTemplateState),
        yeast,
        tempoMap: tempoMapStore.value ?? undefined,
        timeSignatureMap: timeSignatureMapStore.value ?? undefined,
        markers: (markerStore.value?.markers || []).map((message) => ({
            id: message.id,
            beat: message.beat,
            name: message.name || (message as { label?: string }).label || 'Untitled',
            color: message.color,
        })),
        midiLearn,
        takeLanes: takeLaneStore.value ?? undefined,
        ...routing,
        arrangements: arrangements.map((snapshot) => {
            const snapshotMidi: Parameters<typeof serializeProjectMidi>[0] = {
                notesByClipId: snapshot.midi.notesByClipId,
                ccByClipId: snapshot.midi.ccByClipId,
                pitchBendByClipId: snapshot.midi.pitchBendByClipId,
            };
            // Per-arrangement stamp, so every arrangement keeps its own
            // coordinate format the way the top-level midi block does.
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
        }),
        activeArrangementId: arrState.activeArrangementId,
        // Held open so packed audio lands here in the file's key order.
        audioBuffers: undefined,
        adjustmentLayers: { layers: adjustmentLayerStore.value?.layers ?? [] },
        history: { checkpoints: [] },
    };

    return {
        status: 'captured',
        snapshot: {
            data,
            snapshotRevision,
            audioBufferIds: [...allBufferIds],
            freezeOnlyBufferIds: [...frozenBufferIds].filter((id) => !ordinaryBufferIds.has(id)),
        },
    };
}

/** Put packed audio into a snapshot's project and count what could not be packed. */
export function embedProjectAudio(
    snapshot: ProjectSnapshot,
    packed: Record<string, ProjectExportedAudioBuffer>
): { data: ProjectData; missingBufferCount: number } {
    const audioBuffers = { ...packed };
    for (const id of snapshot.freezeOnlyBufferIds) {
        const buffer = audioBuffers[id];
        if (buffer) {
            audioBuffers[id] = { ...buffer, freezeProjectId: snapshot.data.meta.createdAt };
        }
    }
    const missingBufferCount = snapshot.audioBufferIds.filter((id) => !(id in audioBuffers)).length;
    return {
        data: {
            ...snapshot.data,
            audioBuffers: Object.keys(audioBuffers).length > 0 ? audioBuffers : undefined,
        },
        missingBufferCount,
    };
}

function readBuiltProjectData(preparedRevision: string | undefined): BuiltProjectData | null {
    const capture = captureProjectSnapshot(preparedRevision);
    if (capture.status === 'refused') {
        return null;
    }
    const { data, snapshotRevision, audioBufferIds } = capture.snapshot;
    // A read above may have queued a write; refuse a snapshot it moved.
    flushAutomergeStorageWrites();
    if (agentProjectRepairStateStore.value !== null || captureProjectRevision() !== snapshotRevision) {
        return null;
    }
    return { data, missingBufferCount: 0, requiredAudioBufferIds: audioBufferIds, snapshotRevision };
}

/**
 * The project without audio, for Save and the DAWproject and agent readers.
 * Resolves `null` when there is no live project to read, or when it moved off
 * the revision it was read at, so callers can no-op rather than write a
 * malformed or mixed blob.
 */
export function buildProjectData({ preparedRevision }: BuildProjectDataInput = {}): Promise<BuiltProjectData | null> {
    return new Promise((resolve) => {
        resolve(readBuiltProjectData(preparedRevision));
    });
}
