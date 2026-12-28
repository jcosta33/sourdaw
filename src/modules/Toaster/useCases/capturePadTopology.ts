import { getObjectId } from '@automerge/automerge';

import { getAllTracks } from '#/modules/Arrangement/useCases';
import { findPadOutputHost } from '#/modules/AudioEngine/useCases';
import { DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { TOASTER_PAD_COUNT } from '../models/ToasterKit';
import { isToasterPadTrackId } from '../models/ToasterPadTrackId';

function isDevice(value: unknown): value is { id: string; type: string } {
    return isRecord(value) && typeof value.id === 'string' && typeof value.type === 'string';
}

function isManaged(trackId: string, deviceId: string, tracks: readonly unknown[]): boolean {
    const parent = tracks.find((track) => isRecord(track) && track.id === trackId);
    if (
        !isRecord(parent) ||
        !Array.isArray(parent.devices) ||
        !parent.devices.every(isDevice) ||
        findPadOutputHost(parent.devices)?.id !== deviceId
    ) {
        return false;
    }
    const children = tracks.filter((track) => isRecord(track) && track.parentId === trackId);
    return (
        children.length === TOASTER_PAD_COUNT &&
        children.every(
            (track) =>
                isRecord(track) &&
                typeof track.id === 'string' &&
                isToasterPadTrackId(track.id) &&
                track.kind === 'midi' &&
                track.outputId === trackId
        )
    );
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
    return Array.isArray(value);
}

function readTracks(document: Readonly<Record<string, unknown>>): readonly unknown[] | null {
    if (!isRecord(document.tracks) || !isUnknownArray(document.tracks.tracks)) {
        return null;
    }
    return document.tracks.tracks;
}

export function capturePadTopology(trackId: string, deviceId: string) {
    const projected = getAllTracks();
    const root = getCrdtDoc<Readonly<Record<string, unknown>>>(DOC_PREFIX_ROOT);
    if (!root) {
        return undefined;
    }
    const raw = readTracks(root);
    if (!raw) {
        return null;
    }
    const projectedManaged = isManaged(trackId, deviceId, projected);
    const rawManaged = isManaged(trackId, deviceId, raw);
    if (projectedManaged !== rawManaged) {
        return null;
    }
    if (!rawManaged) {
        return {
            status: 'unmanaged' as const,
            children: [],
            isCurrent: () => !isManaged(trackId, deviceId, getAllTracks()),
            matches: (document: Readonly<Record<string, unknown>>) => {
                const tracks = readTracks(document);
                return tracks !== null && !isManaged(trackId, deviceId, tracks);
            },
        };
    }
    const children = projected.filter((track) => track.parentId === trackId);
    const rawChildren = raw.filter((track) => isRecord(track) && track.parentId === trackId);
    const identities: string[] = [];
    for (const [index, child] of rawChildren.entries()) {
        if (!isRecord(child) || child.id !== children[index]?.id || child.outputId !== children[index]?.outputId) {
            return null;
        }
        const identity = getObjectId(child);
        if (typeof identity !== 'string') {
            return null;
        }
        identities.push(identity);
    }
    return {
        status: 'managed' as const,
        children,
        isCurrent: () => {
            const tracks = getAllTracks();
            if (!isManaged(trackId, deviceId, tracks)) {
                return false;
            }
            const current = tracks.filter((track) => track.parentId === trackId);
            return current.every((track, index) => track.id === children[index]?.id && track.outputId === trackId);
        },
        matches: (document: Readonly<Record<string, unknown>>) => {
            const tracks = readTracks(document);
            if (!tracks || !isManaged(trackId, deviceId, tracks)) {
                return false;
            }
            const current = tracks.filter((track) => isRecord(track) && track.parentId === trackId);
            return current.every(
                (track, index) =>
                    isRecord(track) && track.id === children[index]?.id && getObjectId(track) === identities[index]
            );
        },
    };
}
