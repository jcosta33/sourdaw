import { sanitizeTrackSnapshot, type Track, type TrackStoreState } from '#/modules/Arrangement/stores';

type TrackIdentities = {
    clipIds: Set<string>;
    deviceIds: Set<string>;
    alternativeIds: Set<string>;
};

export function isValidReplayClipSpan(clip: { startBeat: number; endBeat: number }): boolean {
    return (
        Number.isFinite(clip.startBeat) &&
        Number.isFinite(clip.endBeat) &&
        clip.startBeat >= 0 &&
        clip.endBeat > clip.startBeat
    );
}

export function hasReplayClipIdCollision(trackState: TrackStoreState | null | undefined, clipId: string): boolean {
    if (!trackState) {
        return true;
    }
    if (trackState.ghostClips?.some((clip) => clip.id === clipId) === true) {
        return true;
    }
    return trackState.tracks.some(
        (track) =>
            track.clips.some((clip) => clip.id === clipId) ||
            track.alternatives.some((alternative) => alternative.clips.some((clip) => clip.id === clipId))
    );
}

function addUniqueId(ids: Set<string>, id: string): boolean {
    if (ids.has(id)) {
        return false;
    }
    ids.add(id);
    return true;
}

function collectInternalIdentities(track: Track): TrackIdentities | null {
    const identities: TrackIdentities = {
        clipIds: new Set<string>(),
        deviceIds: new Set<string>(),
        alternativeIds: new Set<string>(),
    };
    for (const clip of track.clips) {
        if (!addUniqueId(identities.clipIds, clip.id)) {
            return null;
        }
    }
    for (const alternative of track.alternatives) {
        if (!addUniqueId(identities.alternativeIds, alternative.id)) {
            return null;
        }
        for (const clip of alternative.clips) {
            if (!addUniqueId(identities.clipIds, clip.id)) {
                return null;
            }
        }
    }
    for (const device of track.devices) {
        if (!addUniqueId(identities.deviceIds, device.id)) {
            return null;
        }
    }
    for (const midiFx of track.midiFx) {
        if (!addUniqueId(identities.deviceIds, midiFx.id)) {
            return null;
        }
    }
    return identities;
}

function hasTrackIdentityCollision(candidate: Track, identities: TrackIdentities): boolean {
    if (candidate.clips.some((clip) => identities.clipIds.has(clip.id))) {
        return true;
    }
    const alternativeCollides = candidate.alternatives.some(
        (alternative) =>
            identities.alternativeIds.has(alternative.id) ||
            alternative.clips.some((clip) => identities.clipIds.has(clip.id))
    );
    if (alternativeCollides) {
        return true;
    }
    if (candidate.devices.some((device) => identities.deviceIds.has(device.id))) {
        return true;
    }
    return candidate.midiFx.some((midiFx) => identities.deviceIds.has(midiFx.id));
}

function parseCanonicalTrack(trackJson: string): Track | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(trackJson);
    } catch {
        return null;
    }
    const normalized = sanitizeTrackSnapshot({ tracks: [parsed], selectedTrackId: null });
    if (normalized.tracks.length !== 1) {
        return null;
    }
    const track = normalized.tracks[0];
    if (!track || JSON.stringify(track) !== trackJson) {
        return null;
    }
    return track;
}

export function isValidReplayTrackSnapshot(trackJson: string): boolean {
    const track = parseCanonicalTrack(trackJson);
    return track !== null && collectInternalIdentities(track) !== null;
}

export function canRestoreReplayTrack(trackState: TrackStoreState, trackJson: string, trackIndex: number): boolean {
    if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > trackState.tracks.length) {
        return false;
    }
    const track = parseCanonicalTrack(trackJson);
    if (!track) {
        return false;
    }
    const identities = collectInternalIdentities(track);
    if (!identities) {
        return false;
    }
    if (trackState.ghostClips?.some((clip) => identities.clipIds.has(clip.id)) === true) {
        return false;
    }
    return !trackState.tracks.some(
        (candidate) => candidate.id === track.id || hasTrackIdentityCollision(candidate, identities)
    );
}
