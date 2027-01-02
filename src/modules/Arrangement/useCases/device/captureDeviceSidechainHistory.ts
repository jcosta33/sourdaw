import { getObjectId } from '@automerge/automerge';

import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import {
    type DeviceOwnerIncarnation,
    type HandlerCommitValidation,
    type HandlerDeviceOwnerChange,
} from '#/utils/handlerContract';
import { type RoutingCycleSidechainRoute, type RoutingCycleTrack, wouldCreateRoutingCycle } from '#/utils/routingCycle';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { decodeTrackSnapshot } from '../../stores/trackSnapshotDecode';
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
type StockRouteEndpoint = Pick<
    SidechainRouteSnapshot,
    'sourceTrackId' | 'targetTrackId' | 'targetDeviceId' | 'targetParameterId'
>;
type CandidatePublicationInput = {
    document: Readonly<Record<string, unknown>>;
    target: Target;
    expected: ReturnType<typeof readStagedCandidate> | undefined;
    restoredRoutes: readonly SidechainRouteSnapshot[] | undefined;
    validatesRecordedTarget: boolean;
    trackObjectId: string | undefined;
    recordReplacement: RecordReplacementOwner | undefined;
};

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

function isRoutingTrack(value: unknown): value is RoutingCycleTrack {
    if (!isRecord(value) || typeof value.id !== 'string') {
        return false;
    }
    if (value.outputId !== undefined && typeof value.outputId !== 'string') {
        return false;
    }
    return (
        value.sends === undefined ||
        (Array.isArray(value.sends) && value.sends.every((send) => isRecord(send) && typeof send.busId === 'string'))
    );
}

function isRoutingEdge(value: unknown): value is RoutingCycleSidechainRoute {
    return isRecord(value) && typeof value.sourceTrackId === 'string' && typeof value.targetTrackId === 'string';
}

function readCandidateRoutingTracks(document: Readonly<Record<string, unknown>>) {
    if (!isRecord(document.tracks) || !Array.isArray(document.tracks.tracks)) {
        return null;
    }
    const tracks: unknown[] = document.tracks.tracks;
    return tracks.every(isRoutingTrack) ? tracks : null;
}

function readCandidateRoutingEdges(document: Readonly<Record<string, unknown>>) {
    const slot = document.sidechainRoutes;
    if (!isRecord(slot) || !Array.isArray(slot.routes)) {
        return null;
    }
    const rows: unknown[] = slot.routes;
    const edges: unknown[] = [...rows];
    if (slot.clapDetectorRoute !== undefined) {
        edges.push(slot.clapDetectorRoute);
    }
    if (slot.vst3DetectorRoute !== undefined) {
        edges.push(slot.vst3DetectorRoute);
    }
    return edges.every(isRoutingEdge) ? edges : null;
}

function decodeRoutingEndpoint(tracks: readonly RoutingCycleTrack[], trackId: string) {
    const owners = tracks.filter((track) => track.id === trackId);
    if (owners.length !== 1) {
        return null;
    }
    return decodeTrackSnapshot(owners[0]);
}

function isStockRouteEndpoint(value: Record<string, unknown>): value is Record<string, unknown> & StockRouteEndpoint {
    return (
        typeof value.sourceTrackId === 'string' &&
        typeof value.targetTrackId === 'string' &&
        typeof value.targetDeviceId === 'string' &&
        typeof value.targetParameterId === 'string'
    );
}

function restoredRouteIsValid(
    route: StockRouteEndpoint,
    tracks: readonly RoutingCycleTrack[],
    edges: readonly RoutingCycleSidechainRoute[]
): boolean {
    const source = decodeRoutingEndpoint(tracks, route.sourceTrackId);
    const target = decodeRoutingEndpoint(tracks, route.targetTrackId);
    if (
        !source ||
        !target ||
        !getTrackEligibility(source.kind).acceptsRoutingEndpoint ||
        !getTrackEligibility(target.kind).acceptsRoutingEndpoint
    ) {
        return false;
    }
    const devices = target.devices.filter((device) => device.id === route.targetDeviceId);
    const device = devices[0];
    if (devices.length !== 1 || !device) {
        return false;
    }
    if (getSidechainTargetCapability(device.type)?.targetParameterId !== route.targetParameterId) {
        return false;
    }
    return !wouldCreateRoutingCycle({
        sourceId: route.sourceTrackId,
        targetId: route.targetTrackId,
        tracks,
        sidechainRoutes: edges,
    });
}

function readCandidateStockRows(document: Readonly<Record<string, unknown>>) {
    const slot = document.sidechainRoutes;
    if (slot === undefined) {
        return [];
    }
    if (!isRecord(slot) || !Array.isArray(slot.routes)) {
        return null;
    }
    const rows: unknown[] = slot.routes;
    return rows.every(isRecord) ? rows : null;
}

function validateRestoredRoutes(
    document: Readonly<Record<string, unknown>>,
    declared: readonly SidechainRouteSnapshot[] | undefined,
    target: Target,
    validatesRecordedTarget: boolean
): string | null {
    if (!declared || (declared.length === 0 && !validatesRecordedTarget)) {
        return null;
    }
    const candidateRows = readCandidateStockRows(document);
    if (!candidateRows) {
        return 'The restored sidechain routing dependencies are unreadable';
    }
    const surviving = candidateRows.filter((candidate) => {
        if (declared.some((route) => route.id === candidate.id)) {
            return true;
        }
        return (
            validatesRecordedTarget &&
            candidate.targetTrackId === target.trackId &&
            candidate.targetDeviceId === target.deviceId
        );
    });
    if (surviving.length === 0) {
        return null;
    }
    const tracks = readCandidateRoutingTracks(document);
    const edges = readCandidateRoutingEdges(document);
    if (!tracks || !edges) {
        return 'The restored sidechain routing dependencies are unreadable';
    }
    for (const route of surviving) {
        if (!isStockRouteEndpoint(route) || !restoredRouteIsValid(route, tracks, edges)) {
            return 'The restored sidechain route lost its eligible endpoints or became cyclic';
        }
    }
    return null;
}

function validateCandidatePublication({
    document,
    target,
    expected,
    restoredRoutes,
    validatesRecordedTarget,
    trackObjectId,
    recordReplacement,
}: CandidatePublicationInput): string | null {
    const candidate = readCandidate(document, target);
    if (!expected || !candidate || !valuesEqual(expected, candidate)) {
        return 'The device sidechain edit did not reach its recorded owners';
    }
    const routeRefusal = validateRestoredRoutes(document, restoredRoutes, target, validatesRecordedTarget);
    if (routeRefusal) {
        return routeRefusal;
    }
    return recordCandidateReplacement(document, target, trackObjectId, recordReplacement);
}

export function captureDeviceSidechainHistory(
    target: Target,
    isHistoryCurrent?: () => boolean,
    restoredRoutes?: readonly SidechainRouteSnapshot[],
    validatesRecordedTarget = false
) {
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
                const refusal = validateCandidatePublication({
                    document,
                    target,
                    expected,
                    restoredRoutes,
                    validatesRecordedTarget,
                    trackObjectId: source.owner?.trackObjectId,
                    recordReplacement,
                });
                if (refusal) {
                    return refusal;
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
