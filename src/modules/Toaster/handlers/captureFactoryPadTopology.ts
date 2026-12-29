import { type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ToasterFactoryKitAction } from '../events/toasterAppActions';
import { TOASTER_PAD_COUNT } from '../models/ToasterKit';
import { isToasterPadTrackId } from '../models/ToasterPadTrackId';
import { capturePadTopology } from '../useCases/capturePadTopology';

type PadRename = {
    trackId: string;
    expectedName: string;
    name: string;
};

function readPadNames(state: unknown): string[] | null {
    if (!isRecord(state) || !isRecord(state.data) || !isRecord(state.data.kit) || !Array.isArray(state.data.kit.pads)) {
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

function renameKey(rename: PadRename): string {
    return JSON.stringify([rename.trackId, rename.expectedName, rename.name]);
}

function candidatePadRenames(
    context: HandlerValidationContext,
    before: readonly string[],
    after: readonly string[]
): PadRename[] {
    const candidates: PadRename[] = [];
    for (const sibling of context.actions) {
        if (sibling.type !== 'renameTrack') {
            continue;
        }
        const { trackId, expectedName, name } = sibling.payload;
        if (expectedName === undefined || !isToasterPadTrackId(trackId)) {
            continue;
        }
        if (before.some((oldName, index) => oldName === expectedName && after[index] === name)) {
            candidates.push({ trackId, expectedName, name });
        }
    }
    return candidates;
}

function sameRenameSet(required: readonly PadRename[], candidates: readonly PadRename[]): boolean {
    const requiredKeys = new Set(required.map(renameKey));
    const candidateKeys = new Set(candidates.map(renameKey));
    return requiredKeys.size === candidateKeys.size && [...requiredKeys].every((key) => candidateKeys.has(key));
}

function everyCandidateIsRequired(required: readonly PadRename[], candidates: readonly PadRename[]): boolean {
    const requiredKeys = new Set(required.map(renameKey));
    return candidates.every((candidate) => requiredKeys.has(renameKey(candidate)));
}

function readPadRenameContext(action: ToasterFactoryKitAction, context: HandlerValidationContext) {
    const before = readPadNames(action.payload.before);
    const after = readPadNames(action.payload.after);
    if (!before || !after) {
        return { before, after, candidates: [] };
    }
    return { before, after, candidates: candidatePadRenames(context, before, after) };
}

function completePadNames(before: string[] | null, after: string[] | null) {
    if (!before || !after) {
        return null;
    }
    if (before.length !== TOASTER_PAD_COUNT || after.length !== TOASTER_PAD_COUNT) {
        return null;
    }
    return { before, after };
}

function requiredPadRenames(
    children: readonly { id: string; name: string }[],
    before: readonly string[],
    after: readonly string[]
): PadRename[] {
    const required: PadRename[] = [];
    for (const [index, child] of children.entries()) {
        const beforeName = before[index];
        const afterName = after[index];
        if (beforeName === child.name && afterName !== child.name && afterName !== undefined) {
            required.push({ trackId: child.id, expectedName: child.name, name: afterName });
        }
    }
    return required;
}

function matchesWithoutRenames(
    topology: NonNullable<ReturnType<typeof capturePadTopology>>,
    candidates: readonly PadRename[]
) {
    if (candidates.length > 0) {
        return null;
    }
    return topology.matches;
}

function isUndoReplay(context: HandlerValidationContext): boolean {
    return context.replaysRecordedHistory === true && context.recordedRedo === undefined;
}

function renamesMatch(required: readonly PadRename[], candidates: readonly PadRename[], undo: boolean): boolean {
    // Only an undo group with recorded candidates may omit required entries: an inverse kit action can
    // require restoring a pad whose preserved custom label already equals the target kit name, and the
    // forward batch recorded no rename for that child. With no candidates, an incomplete selection may
    // have gained a required-named pad when its cohort later completed, so keep exact set equality.
    const allowMissingRequired = undo && candidates.length > 0;
    if (allowMissingRequired) {
        return everyCandidateIsRequired(required, candidates);
    }
    return sameRenameSet(required, candidates);
}

export function captureFactoryPadTopology(action: ToasterFactoryKitAction, context?: HandlerValidationContext) {
    if (!context) {
        return undefined;
    }
    const topology = capturePadTopology(action.payload.trackId, action.payload.deviceId);
    if (topology === undefined) {
        return undefined;
    }
    if (topology === null) {
        return null;
    }
    const { before, after, candidates } = readPadRenameContext(action, context);
    if (topology.status === 'unmanaged') {
        return matchesWithoutRenames(topology, candidates);
    }
    const names = completePadNames(before, after);
    if (!names) {
        return matchesWithoutRenames(topology, candidates);
    }
    const required = requiredPadRenames(topology.children, names.before, names.after);
    const undo = isUndoReplay(context);
    return renamesMatch(required, candidates, undo) ? topology.matches : null;
}
