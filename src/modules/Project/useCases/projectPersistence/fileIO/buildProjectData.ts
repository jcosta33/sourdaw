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
import { exportCachedAudioBuffers, isMidiTransformDevice } from '#/modules/AudioEngine/useCases';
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
import { readPersistedClapAuxReturn } from '#/modules/Routing/stores';
import { getAllSidechainRoutes } from '#/modules/Routing/useCases';
import { tempoMapStore, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { readCommittedLoopStation } from '#/utils/loopStationProjectData';

import {
    CANONICAL_PROJECT_ID_VERSION,
    PAIRED_CLAP_RETURNS_PROJECT_VERSION,
    isCanonicalProjectId,
    type ProjectData,
    type ProjectExportedAudioBuffer,
} from '../../../models/ProjectData';
import { arrangementStore } from '../../../stores/arrangementStore';
import { projectStore } from '../../../stores/projectStore';
import { syncCurrentArrangementToStore } from '../../arrangement/syncCurrentArrangementToStore';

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
 * be embedded (so the export UX can warn the user). */
export type BuiltProjectData = {
    data: ProjectData;
    missingBufferCount: number;
    requiredAudioBufferIds: readonly string[];
    snapshotRevision: string;
};

type BuildProjectDataInput = {
    /**
     * Embed base64 PCM for every referenced buffer. **Opt-in**, because it is
     * ruinous by default: measured at 420 ms per minute of stereo on the main
     * thread, and `JSON.stringify` throws outright past roughly 17.5 minutes of
     * it (V8's 536,870,888-character ceiling, which is the string type rather
     * than any quota).
     *
     * Only the explicit user-initiated `.sourdaw` export passes `true`. Every
     * live path leaves it off and relies on the raw `Float32Array` copy the
     * audio cache already holds in IndexedDB — the base64 layer existed solely
     * to survive JSON. The snapshot shape is unchanged either way;
     * `audioBuffers` simply stays unset.
     */
    includeAudioBuffers?: boolean;
    /** Save supplies the committed arrangement and timestamp revision. */
    preparedRevision?: string;
};

function captureBuildRevision(preparedRevision: string | undefined): string | null {
    if (agentProjectRepairStateStore.value !== null) {
        return null;
    }
    if (preparedRevision === undefined) {
        syncCurrentArrangementToStore();
    }
    flushAutomergeStorageWrites();
    const revision = captureProjectRevision();
    if (preparedRevision !== undefined && revision !== preparedRevision) {
        return null;
    }
    return revision;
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

function captureCommittedLoopMedia(
    allBufferIds: Set<string>,
    ordinaryBufferIds: Set<string>
): Pick<ProjectData, 'loopStation'> {
    const loopStation = readCommittedLoopStation(getCrdtDoc(DOC_PREFIX_ROOT)?.loopStation);
    for (const slot of loopStation.slots) {
        allBufferIds.add(slot.audioBufferId);
        ordinaryBufferIds.add(slot.audioBufferId);
    }
    return loopStation.slots.length > 0 ? { loopStation } : {};
}

/**
 * Serialize the live module stores into the canonical {@link ProjectData}
 * snapshot — the single source of truth for the `.sourdaw` export *and* the
 * per-project flat-JSON save snapshot the recent-projects read path consumes.
 *
 * Both `exportProjectFile` and `saveProject` call this so the two never drift:
 * the snapshot is exactly the shape `hydrateModuleStoresFromProjectData`
 * consumes. Returns `null` when a required store is unpopulated (no live
 * project), so callers can no-op rather than write a malformed blob.
 */
export async function buildProjectData({
    includeAudioBuffers = false,
    preparedRevision,
}: BuildProjectDataInput = {}): Promise<BuiltProjectData | null> {
    const snapshotRevision = captureBuildRevision(preparedRevision);
    if (snapshotRevision === null) {
        return null;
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
        return null;
    }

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
    for (const arr of arrState.arrangements) {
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
    const committedLoopMedia = captureCommittedLoopMedia(allBufferIds, ordinaryBufferIds);
    const audioBuffers: Record<string, ProjectExportedAudioBuffer> = includeAudioBuffers
        ? await exportCachedAudioBuffers({ bufferIds: [...allBufferIds] })
        : {};
    flushAutomergeStorageWrites();
    if (agentProjectRepairStateStore.value !== null || captureProjectRevision() !== snapshotRevision) {
        return null;
    }
    for (const id of frozenBufferIds) {
        const buffer = audioBuffers[id];
        if (buffer && !ordinaryBufferIds.has(id)) {
            audioBuffers[id] = { ...buffer, freezeProjectId: project.createdAt };
        }
    }

    const resolvedIds = new Set(Object.keys(audioBuffers));
    const missingBufferCount = includeAudioBuffers ? [...allBufferIds].filter((id) => !resolvedIds.has(id)).length : 0;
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
    for (const arrangement of arrState.arrangements) {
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
        ...committedLoopMedia,
        takeLanes: takeLaneStore.value ?? undefined,
        ...routing,
        arrangements: arrState.arrangements.map((snapshot) => {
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
        audioBuffers: Object.keys(audioBuffers).length > 0 ? audioBuffers : undefined,
        adjustmentLayers: { layers: adjustmentLayerStore.value?.layers ?? [] },
        history: { checkpoints: [] },
    };

    return { data, missingBufferCount, requiredAudioBufferIds: [...allBufferIds], snapshotRevision };
}
