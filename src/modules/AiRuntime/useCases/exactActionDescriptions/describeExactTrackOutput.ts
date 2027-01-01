import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { formatContextTrackName } from '../plannedActionDescriptions/formatContextTrackName';

import { resolveActionTrackName } from './resolveActionTrackName';

/** The output route in words, or `null` when its source or target is unknown. */
export function describeExactTrackOutput(
    action: Extract<AppAction, { type: 'setTrackOutput' }>,
    context: ProjectContext,
    actions: readonly AppAction[]
): string | null {
    const source = context.tracks.find((track) => track.id === action.payload.trackId);
    const existingTargetName = formatContextTrackName(action.payload.outputId, context);
    const createdTarget = actions.find(
        (candidate) => candidate.type === 'createBus' && candidate.payload.busId === action.payload.outputId
    );
    const targetName =
        existingTargetName ?? (createdTarget?.type === 'createBus' ? createdTarget.payload.name : null);
    if (!source || !targetName) {
        return null;
    }
    const sourceName = formatContextTrackName(source.id, context) ?? source.name;
    const previousOutputId = action.payload.expectedOutputId ?? source.outputId ?? 'master';
    const previousOutput =
        previousOutputId === 'master' ? 'master' : `"${resolveActionTrackName(previousOutputId, actions, context)}"`;
    return `Route "${sourceName}" from ${previousOutput} to "${targetName}"`;
}
