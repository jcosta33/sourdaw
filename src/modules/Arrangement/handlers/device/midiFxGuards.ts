import { type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type MidiFxSnapshot } from '../../events/arrangementDeviceAppActions';
import { type MidiFxDevice, type Track } from '../../models/Track';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';

export function readMidiFxTargetTrack(trackId: string, context?: HandlerValidationContext): Track | null {
    if (context) {
        return getPlannedTrackState(context, trackId);
    }
    return getTrackStoreState()?.tracks.find((track) => track.id === trackId) ?? null;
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
