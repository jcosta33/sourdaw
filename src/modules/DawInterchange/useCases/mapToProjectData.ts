import { defaultTransportState } from '#/modules/Transport/stores';
import { clampFaderGain } from '#/utils/audioLevelLaw';
import { deduplicateTrackIds } from '#/utils/deduplicateTrackIds';
import { DEFAULT_NEW_TRACK_HEIGHT } from '#/utils/trackHeightLimits';
import { breakTrackParentCycles } from '#/utils/trackParentCycles';

import {
    type DawProjectImportWarning,
    type DawProjectParseResult,
    type DawProjectParsedClip,
    type DawProjectParsedTrack,
} from './dawProjectTypes';
import {
    type ProjectAutomation,
    type ProjectClip,
    type ProjectData,
    type ProjectDevice,
    type ProjectFreezeState,
    type ProjectMarker,
    type ProjectMidi,
    type ProjectMidiNote,
    type ProjectTrack,
    type ProjectTrackAlternative,
} from './projectDataContract';

export type MapToProjectDataInput = {
    parsed: DawProjectParseResult;
    bufferIdsByPath: Map<string, string>;
    assetHashesByPath?: Map<string, string>;
    fileName: string;
    warnings?: DawProjectImportWarning[];
};

const PROJECT_SCHEMA_VERSION = 1;

const defaultFreezeState: ProjectFreezeState = { status: 'unfrozen' };

const PASS_THROUGH_DEVICE_TYPES = new Set<string>([
    'builtin-gain',
    'builtin-synth',
    'builtin-eq',
    'builtin-compressor',
    'builtin-reverb',
    'builtin-delay',
]);

function normalizeDeviceType(raw: string): ProjectDevice {
    const lowered = raw.toLowerCase();
    if (PASS_THROUGH_DEVICE_TYPES.has(lowered)) {
        return {
            id: `dev-${crypto.randomUUID()}`,
            name: lowered,
            type: lowered,
            bypassed: false,
            parameterValues: {},
        };
    }
    return {
        id: `dev-${crypto.randomUUID()}`,
        name: raw || 'External Device',
        type: 'builtin-gain',
        bypassed: false,
        parameterValues: {},
    };
}

function mapNote(note: { pitch: number; startBeat: number; duration: number; velocity: number }): ProjectMidiNote {
    return {
        id: `note-${crypto.randomUUID()}`,
        pitch: note.pitch,
        startBeat: note.startBeat,
        duration: note.duration,
        velocity: note.velocity,
        probability: 100,
    };
}

function resolveAudioClipAsset(input: {
    parsedClip: DawProjectParsedClip;
    bufferIdsByPath: Map<string, string>;
    assetHashesByPath: Map<string, string> | undefined;
    trackName: string;
    warnings?: DawProjectImportWarning[];
}): { bufferId: string | undefined; assetHash: string | undefined } {
    const { parsedClip, bufferIdsByPath, assetHashesByPath, trackName, warnings } = input;
    const isReference = parsedClip.audioAssetMode === 'reference';
    const assetPath = parsedClip.audioAssetPath;
    const bufferId = !isReference && assetPath ? bufferIdsByPath.get(assetPath) : undefined;
    if (!bufferId) {
        warnings?.push({
            kind: 'missing-audio',
            name: parsedClip.name,
            sourceType: 'Clip',
            sourceId: parsedClip.sourceId ?? assetPath,
            context: trackName,
            handling: 'dropped',
            sourceOrder: parsedClip.sourceOrder ?? -1,
        });
    }
    const assetHash = bufferId && assetPath ? assetHashesByPath?.get(assetPath) : undefined;
    return { bufferId, assetHash };
}

function mapAudioClip(input: {
    parsedClip: DawProjectParsedClip;
    trackId: string;
    bufferIdsByPath: Map<string, string>;
    assetHashesByPath: Map<string, string> | undefined;
    trackName: string;
    warnings?: DawProjectImportWarning[];
}): ProjectClip {
    const { parsedClip, trackId } = input;
    const { bufferId, assetHash } = resolveAudioClipAsset(input);
    const clip: ProjectClip = {
        id: parsedClip.id,
        trackId,
        name: parsedClip.name,
        startBeat: parsedClip.startBeat,
        endBeat: parsedClip.endBeat,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: parsedClip.muted ?? false,
        bufferId,
        sampleStartBeat: parsedClip.playStartBeat ?? 0,
    };
    if (assetHash !== undefined) {
        clip.assetHash = assetHash;
    }
    return clip;
}

function mapClip(
    parsedClip: DawProjectParsedClip,
    trackId: string,
    bufferIdsByPath: Map<string, string>,
    assetHashesByPath: Map<string, string> | undefined,
    trackName: string,
    warnings?: DawProjectImportWarning[]
): { clip: ProjectClip; notes: ProjectMidiNote[] } {
    if (parsedClip.type === 'audio') {
        return {
            clip: mapAudioClip({ parsedClip, trackId, bufferIdsByPath, assetHashesByPath, trackName, warnings }),
            notes: [],
        };
    }

    const notes = (parsedClip.notes ?? []).map(mapNote);
    const clip: ProjectClip = {
        id: parsedClip.id,
        trackId,
        name: parsedClip.name,
        startBeat: parsedClip.startBeat,
        endBeat: parsedClip.endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: parsedClip.muted ?? false,
        notes,
    };
    if (parsedClip.playStartBeat !== undefined) {
        clip.midiOffsetBeats = parsedClip.playStartBeat;
    }
    return { clip, notes };
}

type MapTrackInput = {
    parsed: DawProjectParsedTrack;
    bufferIdsByPath: Map<string, string>;
    assetHashesByPath?: Map<string, string>;
    /** Id of the master every non-master track routes to. Only equal to the
     * literal `'master'` when this import synthesizes one; a file that carries
     * its own master supplies whatever id the parser assigned it. */
    masterTrackId: string;
    warnings?: DawProjectImportWarning[];
};

function pushDeviceWarning(input: {
    device: ProjectDevice;
    rawType: string;
    source: NonNullable<DawProjectParsedTrack['deviceSources']>[number] | undefined;
    trackName: string;
    warnings: DawProjectImportWarning[];
}): void {
    const { device, rawType, source, trackName, warnings } = input;
    if (device.type === 'builtin-gain' && !PASS_THROUGH_DEVICE_TYPES.has(rawType.toLowerCase())) {
        const warning: DawProjectImportWarning = {
            kind: 'unsupported-device',
            name: source?.name ?? rawType,
            sourceType: source?.sourceType ?? rawType,
            sourceId: source?.sourceId,
            context: trackName,
            handling: 'substituted',
            sourceOrder: source?.sourceOrder ?? -1,
        };
        if (source?.hasSettings) {
            warning.details = ['settings'];
        }
        warnings.push(warning);
        return;
    }
    if (source?.hasSettings) {
        warnings.push({
            kind: 'unsupported-device-settings',
            name: source.name,
            sourceType: source.sourceType,
            sourceId: source.sourceId,
            context: trackName,
            handling: 'dropped',
            sourceOrder: source.sourceOrder,
        });
    }
}

function mapTrackDevice(
    rawType: string,
    index: number,
    parsed: DawProjectParsedTrack,
    warnings?: DawProjectImportWarning[]
): ProjectDevice {
    const device = normalizeDeviceType(rawType);
    if (warnings) {
        pushDeviceWarning({
            device,
            rawType,
            source: parsed.deviceSources?.[index],
            trackName: parsed.name,
            warnings,
        });
    }
    return device;
}

function mapTrack({ parsed, bufferIdsByPath, assetHashesByPath, masterTrackId, warnings }: MapTrackInput): {
    track: ProjectTrack;
    notesByClipId: Record<string, ProjectMidiNote[]>;
} {
    const notesByClipId: Record<string, ProjectMidiNote[]> = {};
    const clips: ProjectClip[] = [];
    for (const rawClip of parsed.clips) {
        const { clip, notes } = mapClip(rawClip, parsed.id, bufferIdsByPath, assetHashesByPath, parsed.name, warnings);
        clips.push(clip);
        if (notes.length > 0) {
            notesByClipId[clip.id] = notes;
        }
    }

    const devices: ProjectDevice[] =
        parsed.kind === 'midi' && parsed.deviceTypes.length === 0
            ? [
                  {
                      id: `dev-${crypto.randomUUID()}`,
                      name: 'Synth',
                      type: 'builtin-synth',
                      bypassed: false,
                      parameterValues: {},
                  },
              ]
            : parsed.deviceTypes.map((rawType, index) => mapTrackDevice(rawType, index, parsed, warnings));

    const altId = `${parsed.id}-alt-default`;
    const alternatives: ProjectTrackAlternative[] = [{ id: altId, name: 'Alternative 1', clips: [] }];

    const track: ProjectTrack = {
        id: parsed.id,
        name: parsed.name,
        kind: parsed.kind,
        muted: parsed.mute,
        soloed: parsed.solo,
        armed: false,
        // The import twin of `serializeProjectXml`'s export clamp: the fader
        // law, not unity, or a round trip flattens make-up gain on the way in
        // even once the export carries it out.
        gain: clampFaderGain(parsed.volume),
        pan: Math.max(-1, Math.min(1, parsed.pan)),
        color: parsed.color,
        clips,
        devices,
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: defaultFreezeState,
        parentId: parsed.parentId,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: DEFAULT_NEW_TRACK_HEIGHT,
        outputId: parsed.kind === 'master' ? 'hw_out' : masterTrackId,
        automationMode: 'read',
        groupId: null,
        soloSafe: parsed.kind === 'bus',
        notes: '',
        inputId: null,
        activeAlternativeId: altId,
        alternatives,
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };

    return { track, notesByClipId };
}

export function mapToProjectData(input: MapToProjectDataInput): ProjectData {
    const { parsed, bufferIdsByPath, assetHashesByPath, fileName, warnings } = input;
    const now = Date.now();

    // Resolved before the mapping loop: the imported file's own master keeps
    // the id the parser gave it, and every other track has to route to *that*
    // id. Hardcoding the literal `'master'` was only ever right for the
    // synthesized master below, so any file that carried one left every other
    // track pointing at a track that does not exist (audit M-262).
    const importedMasterTrack = parsed.tracks.find((track) => track.kind === 'master');
    const masterTrackId = importedMasterTrack?.id ?? 'master';

    const tracks: ProjectTrack[] = [];
    const notesByClipId: Record<string, ProjectMidiNote[]> = {};
    for (const parsedTrack of parsed.tracks) {
        const mapped = mapTrack({ parsed: parsedTrack, bufferIdsByPath, assetHashesByPath, masterTrackId, warnings });
        tracks.push(mapped.track);
        Object.assign(notesByClipId, mapped.notesByClipId);
    }

    const hasMasterTrack = tracks.some((track) => track.kind === 'master');
    if (!hasMasterTrack) {
        const altId = 'master-alt-default';
        tracks.unshift({
            id: 'master',
            name: 'Master',
            kind: 'master',
            muted: false,
            soloed: false,
            armed: false,
            gain: 0.8,
            pan: 0,
            color: '#64748b',
            clips: [],
            devices: [],
            sends: [],
            midiFx: [],
            frozen: false,
            freezeState: defaultFreezeState,
            parentId: null,
            collapsed: false,
            inputMonitoring: 'auto',
            hidden: false,
            disabled: false,
            height: DEFAULT_NEW_TRACK_HEIGHT,
            outputId: 'hw_out',
            automationMode: 'read',
            groupId: null,
            soloSafe: false,
            notes: '',
            inputId: null,
            activeAlternativeId: altId,
            alternatives: [{ id: altId, name: 'Alternative 1', clips: [] }],
            vcaGroupId: null,
            midiOutputTrackId: null,
            followChordTrack: false,
        });
    }

    const dedupedTracks = deduplicateTrackIds(tracks);
    const resolvedMasterId = dedupedTracks.find((track) => track.kind === 'master')?.id ?? masterTrackId;
    let routedTracks = dedupedTracks;
    if (resolvedMasterId !== masterTrackId) {
        routedTracks = dedupedTracks.map((track) => {
            if (track.kind !== 'master' && track.outputId === masterTrackId) {
                return { ...track, outputId: resolvedMasterId };
            }
            return track;
        });
    }
    const normalizedTracks = breakTrackParentCycles(routedTracks);
    const automation: ProjectAutomation = { lanes: [] };
    const midi: ProjectMidi = { notesByClipId, ccByClipId: {}, pitchBendByClipId: {} };
    const markers: ProjectMarker[] = parsed.markers.map((marker, index) => ({
        id: `marker-${String(index)}-${crypto.randomUUID()}`,
        beat: marker.beat,
        name: marker.name,
        color: '#f59e0b',
    }));

    const tempoMap = parsed.tempoChanges.length > 0 ? { changes: parsed.tempoChanges } : undefined;
    const timeSignatureMap =
        parsed.timeSignatureChanges.length > 0 ? { changes: parsed.timeSignatureChanges } : undefined;

    const name = parsed.meta.title.trim() || fileName.replace(/\.dawproject$/i, '') || 'Imported Project';

    return {
        version: PROJECT_SCHEMA_VERSION,
        meta: {
            name,
            createdAt: now,
            updatedAt: now,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: {
                name: 'Equal Temperament',
                frequencies: Array.from({ length: 128 }, (_, index) => 440 * 2 ** ((index - 69) / 12)),
            },
        },
        transport: {
            tempo: parsed.initialTempo,
            timeSignatureNumerator: parsed.initialTimeSignature.numerator,
            timeSignatureDenominator: parsed.initialTimeSignature.denominator,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 0,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: defaultTransportState.masterGain,
        },
        arrangement: { tracks: normalizedTracks },
        automation,
        midi,
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers,
        tempoMap,
        timeSignatureMap,
        history: { checkpoints: [] },
    };
}
