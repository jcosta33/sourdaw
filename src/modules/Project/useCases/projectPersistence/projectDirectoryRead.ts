import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { prepareExternalProjectDocument } from '#/modules/CrdtDocument/useCases';
import { bytesToBase64 } from '#/utils/base64';

import { type ProjectPcmDurabilitySource } from '../../repositories/project/prepareRegularProjectPcm';
import { projectDirectory } from '../../repositories/project/projectDirectory';
import {
    projectDirectoryBinding,
    type ProjectDirectoryBinding,
} from '../../repositories/project/projectDirectoryBinding';

import { collectProjectAllBufferIds } from './helpers/collectProjectAllBufferIds';
import { collectProjectAudioBufferIds } from './helpers/collectProjectAudioBufferIds';
import { collectProjectOriginalHashes } from './helpers/collectProjectOriginalHashes';
import { collectTrackStateAudioBufferIds } from './helpers/collectTrackStateAudioBufferIds';
import { isHydratableProjectData, type HydratableProjectData } from './helpers/isHydratableProjectData';

const { openProjectDirectory } = projectDirectoryBinding;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asStringOrNull(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

function formatClipMediaBinding(
    clip: Record<string, unknown>,
    bufferField: 'audioBufferId' | 'bufferId'
): string | null {
    const values = [
        asStringOrNull(clip[bufferField]),
        asStringOrNull(clip.originalAudioBufferId),
        asStringOrNull(clip.denoisedAudioBufferId),
        asStringOrNull(clip.assetHash),
    ];
    if (values.every((value) => value === null)) {
        return null;
    }
    return JSON.stringify(values);
}

function collectTrackMediaBindings(
    bindings: Map<string, string>,
    tracks: unknown,
    scope: string,
    bufferField: 'audioBufferId' | 'bufferId'
): void {
    if (!Array.isArray(tracks)) {
        return;
    }
    for (const [trackIndex, track] of tracks.entries()) {
        if (!isRecord(track)) {
            continue;
        }
        const trackId = typeof track.id === 'string' ? track.id : trackIndex;
        const freeze = isRecord(track.freezeState) ? track.freezeState : null;
        const frozenId = freeze?.frozenBufferId ?? track.frozenBufferId;
        if (typeof frozenId === 'string') {
            bindings.set(JSON.stringify([scope, trackIndex, trackId, 'freeze']), frozenId);
        }
        const addClips = (clips: unknown, alternativeId: string, alternativeIndex: number): void => {
            if (!Array.isArray(clips)) {
                return;
            }
            for (const [clipIndex, clip] of clips.entries()) {
                const binding = isRecord(clip) ? formatClipMediaBinding(clip, bufferField) : null;
                if (binding === null) {
                    continue;
                }
                const clipId = isRecord(clip) && typeof clip.id === 'string' ? clip.id : clipIndex;
                bindings.set(
                    JSON.stringify([scope, trackIndex, trackId, alternativeIndex, alternativeId, clipIndex, clipId]),
                    binding
                );
            }
        };
        addClips(track.clips, 'active', -1);
        if (Array.isArray(track.alternatives)) {
            for (const [alternativeIndex, alternative] of track.alternatives.entries()) {
                if (isRecord(alternative)) {
                    const alternativeId = typeof alternative.id === 'string' ? alternative.id : alternativeIndex;
                    addClips(alternative.clips, String(alternativeId), alternativeIndex);
                }
            }
        }
    }
}

function collectDirectoryMediaBindings(
    tracks: unknown,
    arrangements: unknown,
    bufferField: 'audioBufferId' | 'bufferId'
): Map<string, string> {
    const bindings = new Map<string, string>();
    collectTrackMediaBindings(bindings, tracks, 'active', bufferField);
    if (Array.isArray(arrangements)) {
        for (const [index, arrangement] of arrangements.entries()) {
            if (!isRecord(arrangement)) {
                continue;
            }
            const id = typeof arrangement.id === 'string' ? arrangement.id : index;
            const trackState = isRecord(arrangement.tracks) ? arrangement.tracks : null;
            collectTrackMediaBindings(
                bindings,
                trackState?.tracks,
                JSON.stringify(['arrangement', index, id]),
                bufferField
            );
        }
    }
    return bindings;
}

function sameMediaBindings(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
    if (left.size !== right.size) {
        return false;
    }
    for (const [key, value] of left) {
        if (right.get(key) !== value) {
            return false;
        }
    }
    return true;
}

export type PreparedProjectDirectoryRead = {
    projectId: string;
    projectName: string;
    createdAt: number;
    decodedAudioBuffers: Record<string, AudioBuffer>;
    decodedDurabilitySources?: Record<string, ProjectPcmDurabilitySource>;
    frozenAudioBuffers: Record<
        string,
        { sampleRate: number; numberOfChannels: number; channelData: string[]; freezeProjectId: number }
    >;
    media: ReadonlyMap<string, Uint8Array>;
    /** Set for a shared project: its audio is still on the way, so none of it is missing yet. */
    audioArrivesFromSession?: true;
    commitDocument: Awaited<ReturnType<typeof prepareExternalProjectDocument>>['commit'];
};

function selectDeferredDirectoryPcm(snapshot: string): ReadonlySet<string> {
    let data: unknown;
    try {
        data = JSON.parse(snapshot);
    } catch (error) {
        if (error instanceof SyntaxError) {
            return new Set();
        }
        throw error;
    }
    if (!isHydratableProjectData(data)) {
        return new Set();
    }
    return collectDeferredDirectoryPcm(data);
}

function collectDeferredDirectoryPcm(data: HydratableProjectData): ReadonlySet<string> {
    if (!data.activeArrangementId) {
        return new Set();
    }
    const activeIds = new Set([
        ...collectProjectAudioBufferIds({ data }),
        ...collectTrackStateAudioBufferIds(data.arrangement),
    ]);
    const inactiveIds = new Set<string>();
    for (const arrangement of data.arrangements ?? []) {
        if (arrangement.id === data.activeArrangementId || !arrangement.tracks) {
            continue;
        }
        for (const id of collectTrackStateAudioBufferIds(arrangement.tracks)) {
            if (!activeIds.has(id)) {
                inactiveIds.add(id);
            }
        }
    }
    return inactiveIds;
}

function validateDirectoryPcm(
    content: Awaited<ReturnType<typeof projectDirectory.readForReopen>>,
    data: HydratableProjectData
): void {
    const expectedPcm = new Set(collectProjectAllBufferIds(data));
    if (
        expectedPcm.size !== content.pcm.durabilitySources.size + content.pcm.frozen.size ||
        [...expectedPcm].some((id) => !content.pcm.durabilitySources.has(id) && !content.pcm.frozen.has(id))
    ) {
        throw new Error('Project directory PCM references differ from its document');
    }
    const deferred = collectDeferredDirectoryPcm(data);
    for (const entry of content.manifest.pcm) {
        if (
            entry.freezeProjectId === undefined &&
            !deferred.has(entry.bufferId) &&
            !content.pcm.decoded.has(entry.bufferId)
        ) {
            throw new Error(`Project directory active PCM was not prepared: ${entry.bufferId}`);
        }
    }
}

/** Validate the entire generation and prepare playable buffers before changing the open project. */
export async function prepareProjectDirectoryRead(
    binding: ProjectDirectoryBinding,
    shouldContinue: () => boolean
): Promise<PreparedProjectDirectoryRead> {
    const directory = await openProjectDirectory(binding.root, binding.projectId, false);
    const content = await projectDirectory.readForReopen(directory, binding.projectId, shouldContinue, {
        createBuffer: (channels, length, sampleRate) => getAudioContext().createBuffer(channels, length, sampleRate),
        selectDeferred: selectDeferredDirectoryPcm,
    });
    if (!shouldContinue()) {
        throw new Error('Project directory read was superseded');
    }
    const data: unknown = JSON.parse(content.snapshot);
    if (!isHydratableProjectData(data) || data.meta.projectId !== binding.projectId) {
        throw new Error('Project directory snapshot does not match its document identity');
    }
    const expectedHashes = new Set(collectProjectOriginalHashes(data));
    const manifestHashes = new Set([
        ...content.manifest.media.map((entry) => entry.assetHash),
        ...content.manifest.unavailableOriginals,
    ]);
    if (expectedHashes.size !== manifestHashes.size || [...expectedHashes].some((hash) => !manifestHashes.has(hash))) {
        throw new Error('Project directory media references differ from its document');
    }
    validateDirectoryPcm(content, data);
    const frozenAudioBuffers: PreparedProjectDirectoryRead['frozenAudioBuffers'] = {};
    for (const [bufferId, entry] of content.pcm.frozen) {
        const length = (entry.channels[0]?.byteLength ?? 0) / Float32Array.BYTES_PER_ELEMENT;
        if (!length || !Number.isSafeInteger(length)) {
            throw new Error(`Project directory PCM has no samples: ${bufferId}`);
        }
        frozenAudioBuffers[bufferId] = {
            sampleRate: entry.sampleRate,
            numberOfChannels: entry.channels.length,
            channelData: entry.channels.map(bytesToBase64),
            freezeProjectId: entry.freezeProjectId,
        };
    }
    const preparedDocument = await prepareExternalProjectDocument(content.document, binding.projectId);
    if (!shouldContinue()) {
        throw new Error('Project directory document validation was superseded');
    }
    const documentArrangements = isRecord(preparedDocument.rootMediaSlots.arrangements)
        ? preparedDocument.rootMediaSlots.arrangements.arrangements
        : null;
    const documentTracks = isRecord(preparedDocument.rootMediaSlots.tracks)
        ? preparedDocument.rootMediaSlots.tracks.tracks
        : null;
    const documentBindings = collectDirectoryMediaBindings(documentTracks, documentArrangements, 'audioBufferId');
    const snapshotBindings = collectDirectoryMediaBindings(data.arrangement.tracks, data.arrangements, 'bufferId');
    // A matching set of files cannot prove that each clip or freeze owns the same media.
    if (!sameMediaBindings(documentBindings, snapshotBindings)) {
        throw new Error('Project directory media references differ between its document and snapshot');
    }
    return {
        projectId: binding.projectId,
        projectName: data.meta.name,
        createdAt: data.meta.createdAt,
        decodedAudioBuffers: Object.fromEntries(content.pcm.decoded),
        decodedDurabilitySources: Object.fromEntries(content.pcm.durabilitySources),
        frozenAudioBuffers,
        media: content.media,
        commitDocument: preparedDocument.commit,
    };
}
