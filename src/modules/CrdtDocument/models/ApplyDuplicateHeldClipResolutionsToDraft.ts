import { type DuplicateHeldClipRemoval, type DuplicateHeldClipResolutions } from '#/utils/deduplicateClipIds';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function spliceClipList(clips: unknown, clipIndex: number, expectedClipId: string): void {
    if (!Array.isArray(clips) || clipIndex < 0 || clipIndex >= clips.length) {
        return;
    }
    const candidate: unknown = clips[clipIndex];
    if (!isObjectRecord(candidate) || Reflect.get(candidate, 'id') !== expectedClipId) {
        return;
    }
    clips.splice(clipIndex, 1);
}

function applySingleRemoval(tracks: unknown[], removal: DuplicateHeldClipRemoval): void {
    const track: unknown = tracks[removal.trackIndex];
    if (!isObjectRecord(track)) {
        return;
    }
    if (removal.alternativeIndex === -1) {
        spliceClipList(Reflect.get(track, 'clips'), removal.clipIndex, removal.clipId);
        return;
    }
    const alternatives: unknown = Reflect.get(track, 'alternatives');
    if (!Array.isArray(alternatives)) {
        return;
    }
    const alternative: unknown = alternatives[removal.alternativeIndex];
    if (!isObjectRecord(alternative)) {
        return;
    }
    spliceClipList(Reflect.get(alternative, 'clips'), removal.clipIndex, removal.clipId);
}

function retargetClipAutomationLanes(
    draft: Record<string, unknown>,
    winnerTrackIdByClipId: ReadonlyMap<string, string>
): void {
    const automation: unknown = Reflect.get(draft, 'automation');
    const lanes: unknown = isObjectRecord(automation) ? Reflect.get(automation, 'lanes') : null;
    if (!Array.isArray(lanes)) {
        return;
    }
    for (const lane of lanes) {
        if (!isObjectRecord(lane)) {
            continue;
        }
        const clipId: unknown = Reflect.get(lane, 'clipId');
        if (typeof clipId !== 'string') {
            continue;
        }
        const winnerTrackId = winnerTrackIdByClipId.get(clipId);
        if (winnerTrackId !== undefined && winnerTrackId.length > 0 && Reflect.get(lane, 'trackId') !== winnerTrackId) {
            lane.trackId = winnerTrackId;
        }
    }
}

export function applyDuplicateHeldClipResolutionsToDraft(
    draft: unknown,
    resolutions: DuplicateHeldClipResolutions
): void {
    if (!isObjectRecord(draft)) {
        return;
    }
    const tracksSlot: unknown = Reflect.get(draft, 'tracks');
    const tracks: unknown = isObjectRecord(tracksSlot) ? Reflect.get(tracksSlot, 'tracks') : null;
    if (Array.isArray(tracks)) {
        for (const removal of resolutions.removals) {
            applySingleRemoval(tracks, removal);
        }
    }
    retargetClipAutomationLanes(draft, resolutions.winnerTrackIdByClipId);
}
