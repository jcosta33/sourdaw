import { type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiFxSnapshot } from '../../events/arrangementDeviceAppActions';
import { type Track } from '../../models/Track';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';

export function readMidiFxTargetTrack(trackId: string, context?: HandlerValidationContext): Track | null {
    if (context) {
        return getPlannedTrackState(context, trackId);
    }
    return getTrackStoreState()?.tracks.find((track) => track.id === trackId) ?? null;
}

export function matchesExpectedMidiFxIds(track: Track, expectedMidiFxIds: readonly string[] | undefined): boolean {
    if (expectedMidiFxIds === undefined) {
        return true;
    }
    const actualIds = (track.midiFx ?? []).map((fx) => fx.id);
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
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const candidate = value as Partial<MidiFxSnapshot>;
    if (
        typeof candidate.id !== 'string' ||
        candidate.id.length === 0 ||
        typeof candidate.name !== 'string' ||
        (candidate.type !== 'arp' && candidate.type !== 'velocity' && candidate.type !== 'probability') ||
        typeof candidate.bypassed !== 'boolean' ||
        typeof candidate.parameterValues !== 'object' ||
        candidate.parameterValues === null ||
        Array.isArray(candidate.parameterValues)
    ) {
        return false;
    }
    return Object.values(candidate.parameterValues).every((v) => typeof v === 'number' && Number.isFinite(v));
}
