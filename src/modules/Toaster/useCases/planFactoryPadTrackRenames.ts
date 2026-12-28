import { runOutsideAutomergeStoragePublisherScope } from '#/infra/store/storage/createAutomergeStorage';
import { DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { TOASTER_PAD_COUNT, type ToasterKit } from '../models/ToasterKit';
import { TOASTER_KIT_STATE_VERSION } from '../models/ToasterKitState';

import { capturePadTopology } from './capturePadTopology';

function readFactoryPadNames(before: unknown): string[] | null {
    if (!isRecord(before) || before.version !== TOASTER_KIT_STATE_VERSION) {
        return null;
    }
    if (!isRecord(before.data) || !isRecord(before.data.kit) || !Array.isArray(before.data.kit.pads)) {
        return null;
    }
    if (before.data.kit.pads.length !== TOASTER_PAD_COUNT) {
        return null;
    }
    const oldNames: string[] = [];
    for (const pad of before.data.kit.pads) {
        if (!isRecord(pad) || typeof pad.name !== 'string') {
            return null;
        }
        oldNames.push(pad.name);
    }
    return oldNames;
}

function planPadRenames(
    children: readonly { id: string; name: string }[],
    oldNames: readonly string[],
    kit: ToasterKit
): AppAction[] {
    const actions: AppAction[] = [];
    for (const [index, child] of children.entries()) {
        const oldName = oldNames[index];
        const name = kit.pads[index]?.name;
        if (name !== undefined && child.name === oldName && name !== child.name) {
            actions.push({ type: 'renameTrack', payload: { trackId: child.id, name, expectedName: child.name } });
        }
    }
    return actions;
}

function rawTopologyMatches(topology: NonNullable<ReturnType<typeof capturePadTopology>>): boolean {
    return runOutsideAutomergeStoragePublisherScope(() => {
        const document = getCrdtDoc<Readonly<Record<string, unknown>>>(DOC_PREFIX_ROOT);
        return document !== undefined && topology.isCurrent() && topology.matches(document);
    });
}

export function planFactoryPadTrackRenames(trackId: string, deviceId: string, before: unknown, kit: ToasterKit) {
    const oldNames = readFactoryPadNames(before);
    if (!oldNames) {
        return null;
    }
    const topology = capturePadTopology(trackId, deviceId);
    if (topology === undefined) {
        return null;
    }
    if (topology === null) {
        return { status: 'conflict' as const };
    }
    return {
        status: 'planned' as const,
        actions: planPadRenames(topology.children, oldNames, kit),
        isCurrent: () => rawTopologyMatches(topology),
    };
}
