import { runOutsideAutomergeStoragePublisherScope } from '#/infra/store/storage/createAutomergeStorage';
import { DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { TOASTER_PAD_COUNT, type ToasterKit } from '../models/ToasterKit';
import { TOASTER_KIT_STATE_VERSION } from '../models/ToasterKitState';

import { capturePadTopology } from './capturePadTopology';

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
    const topology = capturePadTopology(trackId, deviceId);
    if (topology === undefined) {
        return null;
    }
    if (topology === null) {
        return { status: 'conflict' as const };
    }
    const children = topology.children;
    const actions: AppAction[] = [];
    for (const [index, child] of children.entries()) {
        const oldName = oldNames[index];
        const name = kit.pads[index]?.name;
        if (name !== undefined && child.name === oldName && name !== child.name) {
            actions.push({ type: 'renameTrack', payload: { trackId: child.id, name, expectedName: child.name } });
        }
    }
    function rawTopologyMatches(): boolean {
        return runOutsideAutomergeStoragePublisherScope(() => {
            const document = getCrdtDoc<Readonly<Record<string, unknown>>>(DOC_PREFIX_ROOT);
            return document !== undefined && topology.isCurrent() && topology.matches(document);
        });
    }
    return {
        status: 'planned' as const,
        actions,
        isCurrent: rawTopologyMatches,
    };
}
