import { findDuplicateHeldClipResolutions, type DuplicateHeldClipResolutions } from '#/utils/deduplicateClipIds';

const VALID_TRACK_KINDS = new Set(['audio', 'midi', 'bus', 'master', 'folder', 'vca']);
const VALID_CLIP_TYPES = new Set(['audio', 'midi']);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isEligibleTrack(track: unknown): boolean {
    if (!isObjectRecord(track)) {
        return false;
    }
    const id: unknown = Reflect.get(track, 'id');
    const kind: unknown = Reflect.get(track, 'kind');
    return typeof id === 'string' && id.length > 0 && typeof kind === 'string' && VALID_TRACK_KINDS.has(kind);
}

function isEligibleAlternative(alternative: unknown): boolean {
    if (!isObjectRecord(alternative)) {
        return false;
    }
    const id: unknown = Reflect.get(alternative, 'id');
    const name: unknown = Reflect.get(alternative, 'name');
    return typeof id === 'string' && id.length > 0 && typeof name === 'string';
}

function isEligibleClip(clip: unknown): boolean {
    if (!isObjectRecord(clip)) {
        return false;
    }
    const id: unknown = Reflect.get(clip, 'id');
    const trackId: unknown = Reflect.get(clip, 'trackId');
    const name: unknown = Reflect.get(clip, 'name');
    const startBeat: unknown = Reflect.get(clip, 'startBeat');
    const endBeat: unknown = Reflect.get(clip, 'endBeat');
    const type: unknown = Reflect.get(clip, 'type');
    return (
        typeof id === 'string' &&
        id.length > 0 &&
        typeof trackId === 'string' &&
        typeof name === 'string' &&
        isFiniteNumber(startBeat) &&
        isFiniteNumber(endBeat) &&
        typeof type === 'string' &&
        VALID_CLIP_TYPES.has(type)
    );
}

export function findDocumentDuplicateHeldClipResolutions(document: unknown): DuplicateHeldClipResolutions | null {
    if (!isObjectRecord(document)) {
        return null;
    }
    const tracksSlot: unknown = Reflect.get(document, 'tracks');
    if (!isObjectRecord(tracksSlot)) {
        return null;
    }
    const tracks: unknown = Reflect.get(tracksSlot, 'tracks');
    if (!Array.isArray(tracks)) {
        return null;
    }
    return findDuplicateHeldClipResolutions(tracks, { isEligibleTrack, isEligibleAlternative, isEligibleClip });
}
