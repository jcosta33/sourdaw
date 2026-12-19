import { getObjectId } from '@automerge/automerge';

import { getAllTracks } from '#/modules/Arrangement/useCases';
import { findPadOutputHost } from '#/modules/AudioEngine/useCases';
import { DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ToasterFactoryKitAction } from '../events/toasterAppActions';
import { TOASTER_PAD_COUNT } from '../models/ToasterKit';
import { isToasterPadTrackId } from '../useCases/toasterPadTrackId';

function isDevice(value: unknown): value is { id: string; type: string } {
    return isRecord(value) && typeof value.id === 'string' && typeof value.type === 'string';
}

export function captureFactoryPadTopology(action: ToasterFactoryKitAction, context?: HandlerValidationContext) {
    if (
        !context?.actions.some(
            (sibling) =>
                sibling.type === 'renameTrack' &&
                sibling.payload.expectedName !== undefined &&
                isToasterPadTrackId(sibling.payload.trackId)
        )
    ) {
        return undefined;
    }
    const { trackId, deviceId } = action.payload;
    const tracks = getAllTracks();
    const children = tracks.filter((track) => track.parentId === trackId);
    const childIds = new Set(children.map((track) => track.id));
    const hasManagedRename = context?.actions.some(
        (sibling) =>
            sibling.type === 'renameTrack' &&
            sibling.payload.expectedName !== undefined &&
            isToasterPadTrackId(sibling.payload.trackId) &&
            childIds.has(sibling.payload.trackId)
    );
    if (!hasManagedRename) {
        return undefined;
    }
    const parent = tracks.find((track) => track.id === trackId);
    if (
        !parent ||
        findPadOutputHost(parent.devices)?.id !== deviceId ||
        children.length !== TOASTER_PAD_COUNT ||
        children.some((track) => !isToasterPadTrackId(track.id) || track.kind !== 'midi' || track.outputId !== trackId)
    ) {
        return null;
    }
    const readChildren = (document: Readonly<Record<string, unknown>>) => {
        if (!isRecord(document.tracks) || !Array.isArray(document.tracks.tracks)) {
            return null;
        }
        const rawParent = document.tracks.tracks.find((track: unknown) => isRecord(track) && track.id === trackId);
        if (!isRecord(rawParent) || !Array.isArray(rawParent.devices)) {
            return null;
        }
        if (!rawParent.devices.every(isDevice) || findPadOutputHost(rawParent.devices)?.id !== deviceId) {
            return null;
        }
        return document.tracks.tracks.filter((track: unknown) => isRecord(track) && track.parentId === trackId);
    };
    const root = getCrdtDoc<Readonly<Record<string, unknown>>>(DOC_PREFIX_ROOT);
    const rawChildren = root ? readChildren(root) : null;
    if (!rawChildren || rawChildren.length !== children.length) {
        return null;
    }
    const identities: string[] = [];
    for (const [index, raw] of rawChildren.entries()) {
        if (!isRecord(raw) || raw.id !== children[index]?.id || raw.kind !== 'midi' || raw.outputId !== trackId) {
            return null;
        }
        const identity = getObjectId(raw);
        if (typeof identity !== 'string') {
            return null;
        }
        identities.push(identity);
    }
    return (document: Readonly<Record<string, unknown>>): boolean => {
        const current = readChildren(document);
        return (
            current !== null &&
            current.length === children.length &&
            current.every(
                (track: unknown, index: number) =>
                    isRecord(track) &&
                    track.id === children[index]?.id &&
                    track.kind === 'midi' &&
                    track.outputId === trackId &&
                    getObjectId(track) === identities[index]
            )
        );
    };
}
