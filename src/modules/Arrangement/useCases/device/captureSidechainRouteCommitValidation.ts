import { getObjectId } from '@automerge/automerge';

import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { readSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { type AppAction, type HandlerCommitValidation, type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';

function readRawTrack(document: Readonly<Record<string, unknown>>, trackId: string) {
    if (!isRecord(document.tracks) || !Array.isArray(document.tracks.tracks)) {
        return null;
    }

    let owner: Record<string, unknown> | null = null;
    for (const track of document.tracks.tracks) {
        if (!isRecord(track) || track.id !== trackId) {
            continue;
        }
        if (owner) {
            return null;
        }
        owner = track;
    }
    return owner;
}

function readUniqueRawDevice(tracks: readonly unknown[], route: SidechainRouteSnapshot) {
    let device: Record<string, unknown> | null = null;
    for (const track of tracks) {
        if (!isRecord(track) || !Array.isArray(track.devices)) {
            continue;
        }
        for (const candidate of track.devices) {
            if (!isRecord(candidate) || candidate.id !== route.targetDeviceId) {
                continue;
            }
            if (device || track.id !== route.targetTrackId || typeof candidate.type !== 'string') {
                return null;
            }
            device = candidate;
        }
    }
    return { device };
}

function readRawTarget(document: Readonly<Record<string, unknown>>, route: SidechainRouteSnapshot) {
    const target = readRawTrack(document, route.targetTrackId);
    if (!target || !isRecord(document.tracks) || !Array.isArray(document.tracks.tracks)) {
        return null;
    }

    const owner = readUniqueRawDevice(document.tracks.tracks, route);
    if (!owner) {
        return null;
    }
    const device = owner.device;

    const trackObjectId = getObjectId(target);
    const deviceObjectId = device ? getObjectId(device) : null;
    if (typeof trackObjectId !== 'string' || (device && typeof deviceObjectId !== 'string')) {
        return null;
    }
    return { trackObjectId, deviceObjectId, deviceType: device?.type };
}

function actionRemovesRoute(route: SidechainRouteSnapshot, action: AppAction): boolean {
    if (action.type === 'removeAllTracks') {
        return true;
    }
    if (action.type === 'removeTrack') {
        return action.payload.trackId === route.sourceTrackId || action.payload.trackId === route.targetTrackId;
    }
    if (action.type === 'removeDevice') {
        return action.payload.deviceId === route.targetDeviceId;
    }
    if (action.type !== 'removeSidechainRoute') {
        return false;
    }
    return (
        action.payload.sourceTrackId === route.sourceTrackId &&
        action.payload.targetTrackId === route.targetTrackId &&
        (action.payload.routeId === undefined || action.payload.routeId === route.id)
    );
}

function routeHasLaterRemoval(route: SidechainRouteSnapshot, context: HandlerValidationContext | undefined): boolean {
    return context?.actions.slice(context.actionIndex + 1).some((action) => actionRemovesRoute(route, action)) ?? false;
}

function routeHasLaterReplacement(
    route: SidechainRouteSnapshot,
    context: HandlerValidationContext | undefined
): boolean {
    if (!context) {
        return false;
    }

    let removed = false;
    for (const action of context.actions.slice(context.actionIndex + 1)) {
        if (actionRemovesRoute(route, action)) {
            removed = true;
            continue;
        }
        if (
            removed &&
            action.type === 'addSidechainRoute' &&
            action.payload.clapDetector === undefined &&
            action.payload.vst3Detector === undefined &&
            action.payload.routeId === route.id
        ) {
            return true;
        }
    }
    return false;
}

export function captureSidechainRouteCommitValidation(
    route: SidechainRouteSnapshot,
    context: HandlerValidationContext | undefined
): HandlerCommitValidation | undefined {
    if (context?.executionMode === 'isolated-preview') {
        return undefined;
    }
    const root = getCrdtDoc('root');
    if (!root) {
        return undefined;
    }

    const identity = captureProjectRootIdentity();
    const capturedOwner = readRawTarget(root, route);
    const allowsRemoval = routeHasLaterRemoval(route, context);
    const hasReplacement = routeHasLaterReplacement(route, context);
    const reason = 'The stock sidechain target changed before commit';

    function beforeMutation(document: Readonly<Record<string, unknown>>): string | null {
        if (captureProjectRootIdentity() !== identity) {
            return reason;
        }
        if (!capturedOwner?.deviceObjectId) {
            return null;
        }
        const current = readRawTarget(document, route);
        return current?.trackObjectId === capturedOwner.trackObjectId &&
            current.deviceObjectId === capturedOwner.deviceObjectId &&
            current.deviceType === capturedOwner.deviceType
            ? null
            : reason;
    }

    return {
        documentId: 'root',
        beforeCommit: () => {
            const current = getCrdtDoc('root');
            return current ? beforeMutation(current) : reason;
        },
        beforeMutation,
        validateDocument: (document) => {
            if (hasReplacement) {
                return null;
            }
            const writtenRoute = readSidechainRouteSnapshot(document, route.id);
            if (!writtenRoute) {
                return allowsRemoval ? null : 'The stock sidechain route was not written';
            }
            if (!valuesEqual(writtenRoute, route)) {
                return 'The stock sidechain route changed before commit';
            }
            const source = readRawTrack(document, route.sourceTrackId);
            const owner = readRawTarget(document, route);
            const capability =
                typeof owner?.deviceType === 'string' ? getSidechainTargetCapability(owner.deviceType) : null;
            return source && owner?.deviceObjectId && capability?.targetParameterId === route.targetParameterId
                ? null
                : reason;
        },
        release: () => undefined,
    };
}
