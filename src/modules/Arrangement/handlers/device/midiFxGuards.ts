import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type MidiFxSnapshot } from '../../events/arrangementDeviceAppActions';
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
    return collectCandidateTrackIds(context).some((trackId) => {
        const planned = getPlannedTrackState(context, trackId);
        return planned !== null && trackUsesEntityId(planned, fxId);
    });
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
