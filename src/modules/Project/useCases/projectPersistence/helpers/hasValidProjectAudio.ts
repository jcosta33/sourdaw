import { isCommittedLoopStation, type CommittedLoopStation } from '#/utils/loopStationProjectData';
import { isRecord } from '#/utils/structuralEquality';

import { type ProjectExportedAudioBuffer } from '../../../models/ProjectData';

import { hasCommittedLoopOnNonAudioTrack } from './hasCommittedLoopOnNonAudioTrack';
import { type HydratableArrangementSnapshot, type HydratableProjectTrack } from './hydratableProjectDataTypes';

type AudioBufferReferenceCensus = {
    frozenIds: Set<string>;
    ordinaryIds: Set<string>;
};

const PROJECT_SCOPED_FREEZE_ID = /^freeze-project-(\d+)-/;

function hasForeignEncodedFreezeProjectId(bufferId: string, projectId: number): boolean {
    const match = PROJECT_SCOPED_FREEZE_ID.exec(bufferId);
    if (!match) {
        return false;
    }
    const encodedProjectId = Number(match[1]);
    return !Number.isSafeInteger(encodedProjectId) || encodedProjectId !== projectId;
}

function addTrackBufferReferences(census: AudioBufferReferenceCensus, tracks: readonly HydratableProjectTrack[]): void {
    for (const track of tracks) {
        const frozenBufferId = track.freezeState?.frozenBufferId ?? track.frozenBufferId;
        if (frozenBufferId) {
            census.frozenIds.add(frozenBufferId);
        }
        for (const clip of [...track.clips, ...(track.alternatives ?? []).flatMap((alt) => alt.clips)]) {
            for (const id of [
                clip.bufferId ?? clip.audioBufferId,
                clip.originalAudioBufferId,
                clip.denoisedAudioBufferId,
            ]) {
                if (id) {
                    census.ordinaryIds.add(id);
                }
            }
        }
    }
}

function collectAudioBufferReferences(
    tracks: HydratableProjectTrack[],
    arrangements?: HydratableArrangementSnapshot[],
    loopStation?: CommittedLoopStation
): AudioBufferReferenceCensus {
    const census: AudioBufferReferenceCensus = { frozenIds: new Set(), ordinaryIds: new Set() };
    addTrackBufferReferences(census, tracks);
    for (const arrangement of arrangements ?? []) {
        addTrackBufferReferences(census, arrangement.tracks?.tracks ?? []);
    }
    for (const slot of loopStation?.slots ?? []) {
        census.ordinaryIds.add(slot.audioBufferId);
    }
    return census;
}

function hasValidAudioBufferFormat(buffer: Record<string, unknown>): boolean {
    return (
        typeof buffer.sampleRate === 'number' &&
        Number.isFinite(buffer.sampleRate) &&
        buffer.sampleRate > 0 &&
        typeof buffer.numberOfChannels === 'number' &&
        Number.isInteger(buffer.numberOfChannels) &&
        buffer.numberOfChannels > 0 &&
        Array.isArray(buffer.channelData) &&
        buffer.channelData.length === buffer.numberOfChannels &&
        buffer.channelData.every((channel) => typeof channel === 'string')
    );
}

function hasValidFreezeReference(
    bufferId: string,
    buffer: Record<string, unknown>,
    projectId: number,
    references: AudioBufferReferenceCensus
): boolean {
    return (
        buffer.freezeProjectId === undefined ||
        (buffer.freezeProjectId === projectId &&
            references.frozenIds.has(bufferId) &&
            !references.ordinaryIds.has(bufferId) &&
            !hasForeignEncodedFreezeProjectId(bufferId, projectId))
    );
}

function isAudioBuffers(
    value: unknown,
    projectId: number,
    references: AudioBufferReferenceCensus
): value is Record<string, ProjectExportedAudioBuffer> {
    return (
        isRecord(value) &&
        Object.entries(value).every(
            ([bufferId, buffer]) =>
                isRecord(buffer) &&
                hasValidAudioBufferFormat(buffer) &&
                hasValidFreezeReference(bufferId, buffer, projectId, references)
        )
    );
}

export function hasValidProjectAudio({
    audioBuffers,
    createdAt,
    arrangements,
    tracks,
    loopStation,
}: {
    audioBuffers: unknown;
    createdAt: number;
    arrangements?: HydratableArrangementSnapshot[];
    tracks: HydratableProjectTrack[];
    loopStation: unknown;
}): boolean {
    if (
        loopStation !== undefined &&
        (!isCommittedLoopStation(loopStation) ||
            hasCommittedLoopOnNonAudioTrack(loopStation, tracks, arrangements))
    ) {
        return false;
    }
    if (audioBuffers === undefined) {
        return true;
    }
    const references = collectAudioBufferReferences(tracks, arrangements, loopStation);
    return isAudioBuffers(audioBuffers, createdAt, references);
}
