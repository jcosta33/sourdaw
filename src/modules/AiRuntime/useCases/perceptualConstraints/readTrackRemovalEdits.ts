import { type getExecutableAppActionEffect } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ProjectContext } from '../../models/ProjectContext';
import {
    type Edit,
    edits,
    reachedChainDimensions,
    readReachedTrackIds,
    readRouting,
    readSenderIds,
} from '../../transformers/excludedDimensionEdits';
import { proposalCommandShape } from '../proposalShape/proposalCommandShape';

type ActionEffect = NonNullable<ReturnType<typeof getExecutableAppActionEffect>>;

/** A command's arguments as the registry's target declarations name them. */
function readPayload(action: AppAction): Readonly<Record<string, unknown>> {
    const payload: unknown = 'payload' in action ? action.payload : undefined;
    return isRecord(payload) ? payload : {};
}

/**
 * Removing a track takes its devices and its sends with it, while every track routed into its output
 * is repointed to the output it had, so what lies past it on an output chain stays heard. The removed
 * track owns that loss. A track sending into it loses the whole parallel copy, its output chain
 * included, so each sender owns that one.
 */
export function readTrackRemovalEdits(
    action: AppAction,
    effect: ActionEffect,
    actions: readonly AppAction[],
    context: ProjectContext
): Edit[] | null {
    if (!effect.removes?.includes('track')) {
        return null;
    }
    const trackIds = new Set(context.tracks.map((track) => track.id));
    const removedIds = proposalCommandShape
        .touchedObjectIds(action.type, readPayload(action), context)
        .filter((id) => trackIds.has(id));
    return removedIds.flatMap((removedId) => {
        const detail = `removing ${context.tracks.find((track) => track.id === removedId)?.name ?? removedId}`;
        const sendReach = readReachedTrackIds(readRouting(removedId, actions, context).sends, actions, context);
        const ownLoss = reachedChainDimensions(new Set([removedId, ...sendReach]), context);
        const copyLoss = reachedChainDimensions(readReachedTrackIds([removedId], actions, context), context);
        return [
            ...edits(ownLoss, removedId, detail),
            ...readSenderIds(removedId, actions, context).flatMap((senderId) => edits(copyLoss, senderId, detail)),
        ];
    });
}
