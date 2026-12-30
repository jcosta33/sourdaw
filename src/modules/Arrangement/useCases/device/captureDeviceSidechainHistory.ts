import { getObjectId } from '@automerge/automerge';

import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import {
    type DeviceOwnerIncarnation,
    type HandlerCommitValidation,
    type HandlerDeviceOwnerChange,
} from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { getTrackStoreState } from '../getTrackStoreState';

import { getDeviceSidechainRoutes } from './getDeviceSidechainRoutes';
import { readDevicePatchSnapshot } from './readDevicePatchSnapshot';
import { readRawDevicePatchOwner } from './readRawDevicePatchOwner';

type Target = { trackId: string; deviceId: string };
type Restoration = {
    previous: DeviceOwnerIncarnation;
    rebind: (owner: HandlerDeviceOwnerChange) => void;
    restoresMissingTrack: boolean;
    retiresOccupant: boolean;
    replacementOwner?: DeviceOwnerIncarnation;
};
type RecordReplacementOwner = (owner: DeviceOwnerIncarnation) => void;

function readRouteSlot(document: Readonly<Record<string, unknown>>) {
    const slot = document.sidechainRoutes;
    if (slot === undefined) {
        return { value: undefined, identities: [] };
    }
    if (!isRecord(slot) || !Array.isArray(slot.routes) || !slot.routes.every(isRecord)) {
        return null;
    }
    return {
        value: structuredClone(slot),
        identities: [getObjectId(slot), getObjectId(slot.routes), ...slot.routes.map((route) => getObjectId(route))],
    };
}

function readRawAuthority(document: Readonly<Record<string, unknown>>, target: Target) {
    const routes = readRouteSlot(document);
    const device = readDevicePatchSnapshot(document, { ...target, parameterIds: [] });
    if (!routes || !device) {
        return null;
    }
    return {
        routes,
        owner: readRawDevicePatchOwner(document, target),
        devices: device.owners.map(({ trackId, device: value }) => ({ trackId, device: structuredClone(value) })),
    };
}

function readCandidate(document: Readonly<Record<string, unknown>>, target: Target) {
    const device = readDevicePatchSnapshot(document, { ...target, parameterIds: [] });
    const slot = document.sidechainRoutes;
    if (!device || (slot !== undefined && (!isRecord(slot) || !Array.isArray(slot.routes)))) {
        return null;
    }
    const rows: unknown[] = isRecord(slot) && Array.isArray(slot.routes) ? slot.routes : [];
    if (!rows.every(isRecord)) {
        return null;
    }
    return {
        devices: device.owners.map(({ trackId, device: value }) => ({ trackId, device: value })),
        routes: rows
            .filter((route) => route.targetDeviceId === target.deviceId)
            .toSorted((left, right) => String(left.id).localeCompare(String(right.id))),
    };
}

function readStagedCandidate(target: Target) {
    return {
        devices: (getTrackStoreState()?.tracks ?? []).flatMap((track) =>
            track.devices
                .filter((device) => device.id === target.deviceId)
                .map((device) => ({ trackId: track.id, device: structuredClone(device) }))
        ),
        routes: getDeviceSidechainRoutes(target.deviceId),
    };
}

function restorationMatchesBase(
    root: Readonly<Record<string, unknown>>,
    target: Target,
    restoration: Restoration
): boolean {
    if (readStagedCandidate(target).devices.length > 0) {
        return false;
    }
    const owner = readRawDevicePatchOwner(root, target);
    if (owner && owner.trackObjectId !== restoration.previous.trackObjectId) {
        return false;
    }
    if (owner?.deviceObjectId) {
        if (!restoration.retiresOccupant) {
            return false;
        }
        return valuesEqual(restoration.replacementOwner, {
            trackObjectId: owner.trackObjectId,
            deviceObjectId: owner.deviceObjectId,
        });
    }
    return owner !== null || restoration.restoresMissingTrack;
}

function recordCandidateReplacement(
    document: Readonly<Record<string, unknown>>,
    target: Target,
    trackObjectId: string | undefined,
    record: RecordReplacementOwner | undefined
): string | null {
    if (!record) {
        return null;
    }
    const owner = readRawDevicePatchOwner(document, target);
    if (!owner?.deviceObjectId || owner.trackObjectId !== trackObjectId) {
        return 'The grouped device replacement did not create its recorded owner';
    }
    record({ trackObjectId: owner.trackObjectId, deviceObjectId: owner.deviceObjectId });
    return null;
}

export function captureDeviceSidechainHistory(target: Target, isHistoryCurrent?: () => boolean) {
    const root = getCrdtDoc('root');
    const identity = captureProjectRootIdentity();
    const source = root ? readRawAuthority(root, target) : null;

    function validateSource(document: Readonly<Record<string, unknown>>): string | null {
        if (isHistoryCurrent && !isHistoryCurrent()) {
            return 'The recorded sidechain removal changed before publication';
        }
        if (captureProjectRootIdentity() !== identity || !valuesEqual(source, readRawAuthority(document, target))) {
            return 'The device or sidechain routes changed before publication';
        }
        return null;
    }

    return (
        restoration?: Restoration,
        recordReplacement?: RecordReplacementOwner
    ): HandlerCommitValidation | null | undefined => {
        if (!root) {
            return undefined;
        }
        const current = getCrdtDoc('root');
        if (!source || !current || validateSource(current) !== null) {
            return null;
        }
        if (restoration && !restorationMatchesBase(root, target, restoration)) {
            return null;
        }

        let expected: ReturnType<typeof readStagedCandidate> | undefined;
        let restoredOwner: DeviceOwnerIncarnation | undefined;
        return {
            documentId: 'root',
            beforeCommit: () => {
                const current = getCrdtDoc('root');
                if (!current) {
                    return 'The project root disappeared before device sidechain publication';
                }
                const refusal = validateSource(current);
                if (refusal) {
                    return refusal;
                }
                expected = readStagedCandidate(target);
                return null;
            },
            beforeMutation: validateSource,
            validateDocument: (document) => {
                if (!expected || !valuesEqual(expected, readCandidate(document, target))) {
                    return 'The device sidechain edit did not reach its recorded owners';
                }
                const replacementRefusal = recordCandidateReplacement(
                    document,
                    target,
                    source.owner?.trackObjectId,
                    recordReplacement
                );
                if (replacementRefusal) {
                    return replacementRefusal;
                }
                if (restoration) {
                    const owner = readRawDevicePatchOwner(document, target);
                    if (owner?.deviceObjectId) {
                        restoredOwner = { trackObjectId: owner.trackObjectId, deviceObjectId: owner.deviceObjectId };
                    }
                }
                return null;
            },
            release: () => undefined,
            afterPublication: () => {
                if (restoration && restoredOwner && captureProjectRootIdentity() === identity) {
                    restoration.rebind({ ...target, previous: restoration.previous, current: restoredOwner });
                }
            },
        };
    };
}
