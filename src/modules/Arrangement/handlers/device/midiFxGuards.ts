import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type MidiFxSnapshot } from '../../events/arrangementDeviceAppActions';
import { type TrackClipStateSnapshot } from '../../events/arrangementTrackSnapshots';
import { type MidiFxDevice, type Track } from '../../models/Track';
import { trackUsesEntityId } from '../../models/TrackUsesEntityId';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';

export function readMidiFxTargetTrack(trackId: string, context?: HandlerValidationContext): Track | null {
    if (context) {
        return getPlannedTrackState(context, trackId);
    }
    return getTrackStoreState()?.tracks.find((track) => track.id === trackId) ?? null;
}

function addIfPresent(ids: Set<string>, id: string | undefined): void {
    if (id) {
        ids.add(id);
    }
}

function collectTrackClipStateIds(entries: readonly TrackClipStateSnapshot[], ids: Set<string>): void {
    for (const entry of entries) {
        addIfPresent(ids, entry.trackId);
        for (const clip of entry.clips) {
            addIfPresent(ids, clip.id);
        }
        for (const device of entry.trackFields.devices) {
            addIfPresent(ids, device.id);
        }
        for (const alt of entry.trackFields.alternatives) {
            addIfPresent(ids, alt.id);
            for (const clip of alt.clips) {
                addIfPresent(ids, clip.id);
            }
        }
    }
}

function applyClipCreateBatchIdChange(action: AppAction, ids: Set<string>): boolean {
    if (action.type === 'addClip' || action.type === 'drawClip') {
        addIfPresent(ids, action.payload.id);
        return true;
    }
    if (
        action.type === 'duplicateClip' ||
        action.type === 'duplicateClipToNextBar' ||
        action.type === 'duplicateClipAt' ||
        action.type === 'glueClips'
    ) {
        addIfPresent(ids, action.payload.targetClipId);
        return true;
    }
    if (action.type === 'splitClip') {
        addIfPresent(ids, action.payload.rightClipId);
        return true;
    }
    return false;
}

function applyClipRestoreAndRemoveBatchIdChange(action: AppAction, ids: Set<string>): boolean {
    if (action.type === 'restoreClipSplitState') {
        addIfPresent(ids, action.payload.clipId);
        addIfPresent(ids, action.payload.rightClipId);
        return true;
    }
    if (action.type === 'restoreDrawnClip' || action.type === 'restoreClip') {
        addIfPresent(ids, action.payload.clipId);
        return true;
    }
    if (action.type === 'restoreClipGlueState') {
        for (const clip of action.payload.replacement.clips) {
            addIfPresent(ids, clip.id);
        }
        return true;
    }
    if (action.type === 'removeClip' || action.type === 'discardDuplicatedClip' || action.type === 'discardDrawnClip') {
        ids.delete(action.payload.clipId);
        return true;
    }
    return false;
}

function applyAlternativeBatchIdChange(action: AppAction, ids: Set<string>): boolean {
    if (action.type === 'createTrackAlternative') {
        addIfPresent(ids, action.payload.alternativeId);
        return true;
    }
    if (action.type === 'restoreTrackAlternativeState') {
        for (const alt of action.payload.replacement.alternatives) {
            addIfPresent(ids, alt.id);
        }
        for (const clip of action.payload.replacement.clips) {
            addIfPresent(ids, clip.id);
        }
        return true;
    }
    if (action.type === 'restoreTrackClipStates') {
        collectTrackClipStateIds(action.payload.replacement, ids);
        return true;
    }
    return false;
}

function applyTrackCreateBatchIdChange(action: AppAction, ids: Set<string>): boolean {
    if (action.type === 'addTrack') {
        addIfPresent(ids, action.payload.id);
        addIfPresent(ids, action.payload.initialAlternativeId);
        addIfPresent(ids, action.payload.initialDeviceId);
        return true;
    }
    if (action.type === 'createBus') {
        addIfPresent(ids, action.payload.busId);
        addIfPresent(ids, action.payload.initialAlternativeId);
        return true;
    }
    if (action.type === 'createFolder') {
        addIfPresent(ids, action.payload.folderTrackId);
        addIfPresent(ids, action.payload.initialAlternativeId);
        return true;
    }
    if (action.type === 'duplicateTrack') {
        addIfPresent(ids, action.payload.targetTrackId);
        return true;
    }
    if (action.type === 'importStemSet') {
        addIfPresent(ids, action.payload.folderId);
        addIfPresent(ids, action.payload.folderAlternativeId);
        for (const stem of action.payload.stems) {
            addIfPresent(ids, stem.trackId);
            addIfPresent(ids, stem.trackAlternativeId);
            addIfPresent(ids, stem.clipId);
        }
        return true;
    }
    return false;
}

function applyTrackRestoreAndRemoveBatchIdChange(
    action: AppAction,
    ids: Set<string>,
    restoredTrackSnapshots: Map<string, Partial<Track>>
): void {
    if (action.type === 'restoreTrack') {
        addIfPresent(ids, action.payload.trackId);
        restoredTrackSnapshots.set(action.payload.trackId, action.payload.trackSnapshot);
        return;
    }
    if (action.type === 'restoreTracks') {
        for (const restore of action.payload.restores) {
            addIfPresent(ids, restore.trackId);
            restoredTrackSnapshots.set(restore.trackId, restore.trackSnapshot);
        }
        return;
    }
    if (action.type === 'removeTrack' || action.type === 'discardCreatedTrack') {
        ids.delete(action.payload.trackId);
        restoredTrackSnapshots.delete(action.payload.trackId);
        return;
    }
    if (action.type === 'discardCreatedTracks') {
        for (const trackId of action.payload.trackIds) {
            ids.delete(trackId);
            restoredTrackSnapshots.delete(trackId);
        }
        return;
    }
    if (action.type === 'removeAllTracks') {
        ids.clear();
        restoredTrackSnapshots.clear();
    }
}

function collectBatchIntroducedState(context: HandlerValidationContext): {
    introducedIds: Set<string>;
    restoredTrackSnapshots: Map<string, Partial<Track>>;
} {
    const introducedIds = new Set<string>();
    const restoredTrackSnapshots = new Map<string, Partial<Track>>();
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (
            applyClipCreateBatchIdChange(action, introducedIds) ||
            applyClipRestoreAndRemoveBatchIdChange(action, introducedIds) ||
            applyAlternativeBatchIdChange(action, introducedIds) ||
            applyTrackCreateBatchIdChange(action, introducedIds)
        ) {
            continue;
        }
        applyTrackRestoreAndRemoveBatchIdChange(action, introducedIds, restoredTrackSnapshots);
    }
    return { introducedIds, restoredTrackSnapshots };
}

function extractCreatedTrackId(action: AppAction): string | undefined {
    if (action.type === 'addTrack') {
        return action.payload.id;
    }
    if (action.type === 'createBus') {
        return action.payload.busId;
    }
    if (action.type === 'createFolder') {
        return action.payload.folderTrackId;
    }
    if (action.type === 'duplicateTrack') {
        return action.payload.targetTrackId;
    }
    if (action.type === 'restoreTrack') {
        return action.payload.trackId;
    }
    return undefined;
}

function collectCandidateTrackIds(context: HandlerValidationContext): readonly string[] {
    const ids = new Set<string>();
    for (const track of getTrackStoreState()?.tracks ?? []) {
        ids.add(track.id);
    }
    for (const action of context.actions.slice(0, context.actionIndex)) {
        const createdId = extractCreatedTrackId(action);
        if (createdId) {
            ids.add(createdId);
        }
    }
    return [...ids];
}

export function hasMidiFxIdCollision(fxId: string, context?: HandlerValidationContext): boolean {
    if (!context) {
        return (getTrackStoreState()?.tracks ?? []).some((track) => trackUsesEntityId(track, fxId));
    }
    const { introducedIds, restoredTrackSnapshots } = collectBatchIntroducedState(context);
    if (introducedIds.has(fxId)) {
        return true;
    }
    const plannedByTrackId = new Map<string, Track | null>();
    for (const trackId of collectCandidateTrackIds(context)) {
        const planned = getPlannedTrackState(context, trackId);
        plannedByTrackId.set(trackId, planned);
        if (planned !== null && trackUsesEntityId(planned, fxId)) {
            return true;
        }
    }
    for (const [trackId, snapshot] of restoredTrackSnapshots) {
        if ((plannedByTrackId.get(trackId) ?? null) === null && trackUsesEntityId(snapshot, fxId)) {
            return true;
        }
    }
    return false;
}

export function findTargetMidiFx(track: Track | null, fxId: string): MidiFxDevice | undefined {
    if (track?.kind !== 'midi') {
        return undefined;
    }
    return track.midiFx.find((candidate) => candidate.id === fxId);
}

export function matchesExpectedMidiFxIds(track: Track, expectedMidiFxIds: readonly string[] | undefined): boolean {
    if (expectedMidiFxIds === undefined) {
        return true;
    }
    const actualIds = track.midiFx.map((fx) => fx.id);
    return (
        expectedMidiFxIds.length === actualIds.length && expectedMidiFxIds.every((id, index) => actualIds[index] === id)
    );
}

export function isSameMidiFxSnapshot(a: MidiFxSnapshot, b: MidiFxSnapshot): boolean {
    if (a.id !== b.id || a.name !== b.name || a.type !== b.type || a.bypassed !== b.bypassed) {
        return false;
    }
    const aKeys = Object.keys(a.parameterValues);
    const bKeys = Object.keys(b.parameterValues);
    if (aKeys.length !== bKeys.length) {
        return false;
    }
    return aKeys.every(
        (key) => Object.hasOwn(b.parameterValues, key) && Object.is(a.parameterValues[key], b.parameterValues[key])
    );
}

export function isStringArray(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isValidMidiFxSnapshot(value: unknown): value is MidiFxSnapshot {
    if (!isRecord(value)) {
        return false;
    }
    if (
        typeof value.id !== 'string' ||
        value.id.length === 0 ||
        typeof value.name !== 'string' ||
        (value.type !== 'arp' && value.type !== 'velocity' && value.type !== 'probability') ||
        typeof value.bypassed !== 'boolean' ||
        !isRecord(value.parameterValues)
    ) {
        return false;
    }
    return Object.values(value.parameterValues).every((v) => typeof v === 'number' && Number.isFinite(v));
}
