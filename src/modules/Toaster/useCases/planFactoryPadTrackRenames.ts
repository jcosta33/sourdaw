import { runOutsideAutomergeStoragePublisherScope } from '#/infra/store/storage/createAutomergeStorage';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import { findPadOutputHost } from '#/modules/AudioEngine/useCases';
import { DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { TOASTER_PAD_COUNT, type ToasterKit } from '../models/ToasterKit';
import { TOASTER_KIT_STATE_VERSION } from '../models/ToasterKitState';
import { isToasterPadTrackId } from '../models/ToasterPadTrackId';

export function planFactoryPadTrackRenames(trackId: string, deviceId: string, before: unknown, kit: ToasterKit) {
    if (
        !isRecord(before) ||
        before.version !== TOASTER_KIT_STATE_VERSION ||
        !isRecord(before.data) ||
        !isRecord(before.data.kit) ||
        !Array.isArray(before.data.kit.pads) ||
        before.data.kit.pads.length !== TOASTER_PAD_COUNT
    ) {
        return null;
    }
    const oldNames = before.data.kit.pads.map((pad: unknown) =>
        isRecord(pad) && typeof pad.name === 'string' ? pad.name : null
    );
    if (oldNames.some((name) => name === null)) {
        return null;
    }
    const tracks = getAllTracks();
    const parent = tracks.find((track) => track.id === trackId);
    if (!parent || findPadOutputHost(parent.devices)?.id !== deviceId) {
        return null;
    }
    const children = tracks.filter((track) => track.parentId === trackId);
    if (
        children.length !== TOASTER_PAD_COUNT ||
        children.some((track) => !isToasterPadTrackId(track.id) || track.kind !== 'midi' || track.outputId !== trackId)
    ) {
        return null;
    }
    const actions: AppAction[] = [];
    for (const [index, child] of children.entries()) {
        const oldName = oldNames[index];
        const name = kit.pads[index]?.name;
        if (name !== undefined && child.name === oldName && name !== child.name) {
            actions.push({ type: 'renameTrack', payload: { trackId: child.id, name, expectedName: child.name } });
        }
    }
    if (actions.length === 0) {
        return null;
    }
    function rawOrderMatches(): boolean {
        return runOutsideAutomergeStoragePublisherScope(() => {
            const document = getCrdtDoc<Readonly<Record<string, unknown>>>(DOC_PREFIX_ROOT);
            if (!document || !isRecord(document.tracks) || !Array.isArray(document.tracks.tracks)) {
                return false;
            }
            const rawChildren = document.tracks.tracks.filter(
                (track: unknown) => isRecord(track) && track.parentId === trackId
            );
            return (
                rawChildren.length === children.length &&
                rawChildren.every(
                    (track: unknown, index: number) =>
                        isRecord(track) &&
                        track.id === children[index]?.id &&
                        track.kind === 'midi' &&
                        track.outputId === trackId
                )
            );
        });
    }
    if (!rawOrderMatches()) {
        return null;
    }
    return {
        actions,
        isCurrent: () => {
            const current = getAllTracks();
            const currentParent = current.find((track) => track.id === trackId);
            if (!currentParent || findPadOutputHost(currentParent.devices)?.id !== deviceId) {
                return false;
            }
            const currentChildren = current.filter((track) => track.parentId === trackId);
            return (
                rawOrderMatches() &&
                currentChildren.length === children.length &&
                currentChildren.every(
                    (track, index) =>
                        track.id === children[index]?.id && track.kind === 'midi' && track.outputId === trackId
                )
            );
        },
    };
}
