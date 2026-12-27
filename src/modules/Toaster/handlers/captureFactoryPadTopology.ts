import { type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ToasterFactoryKitAction } from '../events/toasterAppActions';
import { TOASTER_PAD_COUNT } from '../models/ToasterKit';
import { isToasterPadTrackId } from '../models/ToasterPadTrackId';
import { capturePadTopology } from '../useCases/capturePadTopology';

function readPadNames(state: unknown): string[] | null {
    if (
        !isRecord(state) ||
        !isRecord(state.data) ||
        !isRecord(state.data.kit) ||
        !Array.isArray(state.data.kit.pads) ||
        state.data.kit.pads.length !== TOASTER_PAD_COUNT
    ) {
        return null;
    }
    const names: string[] = [];
    for (const pad of state.data.kit.pads) {
        if (!isRecord(pad) || typeof pad.name !== 'string') {
            return null;
        }
        names.push(pad.name);
    }
    return names;
}

function isManagedPadRename(action: ToasterFactoryKitAction, sibling: HandlerValidationContext['actions'][number]) {
    if (
        sibling.type !== 'renameTrack' ||
        sibling.payload.expectedName === undefined ||
        !isToasterPadTrackId(sibling.payload.trackId)
    ) {
        return false;
    }
    const before = readPadNames(action.payload.before);
    const after = readPadNames(action.payload.after);
    if (!before || !after) {
        return false;
    }
    const { expectedName, name } = sibling.payload;
    return before.some(
        (oldName, index) =>
            (expectedName === oldName && name === after[index]) || (expectedName === after[index] && name === oldName)
    );
}

export function captureFactoryPadTopology(action: ToasterFactoryKitAction, context?: HandlerValidationContext) {
    if (!context) {
        return undefined;
    }
    const managedRename = context.actions.some((sibling) => isManagedPadRename(action, sibling));
    if (context.replaysRecordedHistory && !managedRename) {
        return undefined;
    }
    const topology = capturePadTopology(action.payload.trackId, action.payload.deviceId);
    if (topology === undefined) {
        return undefined;
    }
    if (topology === null || (managedRename && topology.status !== 'managed')) {
        return null;
    }
    return topology.matches;
}
