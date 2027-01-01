import { type getExecutableAppActionEffect, getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ProjectContext } from '../../models/ProjectContext';
import {
    type AutomatedParameter,
    automatedParameterDimensions,
    type Edit,
    edits,
    readLane,
} from '../../transformers/excludedDimensionEdits';
import { proposalCommandShape } from '../proposalShape/proposalCommandShape';

import { readTrackRemovalEdits } from './readTrackRemovalEdits';

type ActionEffect = NonNullable<ReturnType<typeof getExecutableAppActionEffect>>;
type EffectDimension = ActionEffect['dimensions'][number];
type TargetCapability = NonNullable<
    ReturnType<typeof getExecutableAppActionGroundingRules>
>['targetRules'][number]['capability'];

/** The effect dimensions through which a command can change what a track sounds like. */
const SOUND_DIMENSIONS: ReadonlySet<EffectDimension> = new Set(['processing', 'routing', 'automation']);
/**
 * Targets that name a channel strip or a group of them, never a device on one. A processing or
 * automation write reaching only these moves a fader or a pan, which shapes neither space nor spectrum.
 */
const CHANNEL_TARGET_CAPABILITIES: ReadonlySet<TargetCapability> = new Set([
    'track',
    'routable-source',
    'vca-group',
    'vca-member-track',
]);

/** A command's arguments as the registry's target declarations name them. */
function readPayload(action: AppAction): Readonly<Record<string, unknown>> {
    const payload: unknown = 'payload' in action ? action.payload : undefined;
    return isRecord(payload) ? payload : {};
}

/**
 * The parameter an automation write draws: the one it names beside its track, or the one its lane
 * target automates, read from the registry's own target declaration.
 */
function readAutomatedParameter(
    action: AppAction,
    actions: readonly AppAction[],
    context: ProjectContext
): AutomatedParameter | null {
    const payload = readPayload(action);
    if (typeof payload.parameterId === 'string' && typeof payload.trackId === 'string') {
        return { trackId: payload.trackId, parameterId: payload.parameterId };
    }
    const laneRule = getExecutableAppActionGroundingRules(action.type)?.targetRules.find(
        (rule) => rule.capability === 'automation-lane'
    );
    const laneId = laneRule === undefined ? undefined : payload[laneRule.argument];
    return typeof laneId === 'string' ? readLane(laneId, actions, context) : null;
}

function readAutomationEdits(
    action: AppAction,
    effect: ActionEffect,
    actions: readonly AppAction[],
    context: ProjectContext
): Edit[] | null {
    if (!effect.dimensions.includes('automation')) {
        return null;
    }
    const automated = readAutomatedParameter(action, actions, context);
    if (automated === null) {
        return null;
    }
    const dimensions = automatedParameterDimensions(automated.parameterId, actions, context);
    return edits(dimensions, automated.trackId, automated.parameterId);
}

/** A write that moves only channel strips: processing or automation whose every target is one. */
function isChannelStripWrite(action: AppAction, effect: ActionEffect): boolean {
    const targets = getExecutableAppActionGroundingRules(action.type)?.targetRules ?? [];
    return (
        targets.length > 0 &&
        effect.dimensions.every((dimension) => dimension === 'processing' || dimension === 'automation') &&
        targets.every((rule) => CHANNEL_TARGET_CAPABILITIES.has(rule.capability))
    );
}

/**
 * Every command whose declared effect reaches a track's processing, routing or automation that no
 * reader above places is refused on the tracks it touches. An arrangement edit carries the
 * automation and routing of the content it moves, and the holds measure what it changes.
 */
function readUnclassifiedEdits(action: AppAction, effect: ActionEffect, context: ProjectContext): Edit[] {
    const reachesSound = effect.dimensions.some((dimension) => SOUND_DIMENSIONS.has(dimension));
    if (!reachesSound || effect.dimensions.includes('arrangement') || isChannelStripWrite(action, effect)) {
        return [];
    }
    const trackIds = new Set(context.tracks.map((track) => track.id));
    const owners = proposalCommandShape
        .touchedObjectIds(action.type, readPayload(action), context)
        .filter((id) => trackIds.has(id));
    const reach = effect.dimensions.join(' and ');
    if (owners.length === 0) {
        return edits(['unclassified'], null, reach);
    }
    return owners.flatMap((trackId) => edits(['unclassified'], trackId, reach));
}

/** What the command's declared effect says it edits, failing closed as `unclassified` for a sound edit no reader places. */
export function readEffectDeclaredEdits(
    action: AppAction,
    actions: readonly AppAction[],
    context: ProjectContext,
    effect: ActionEffect
): Edit[] {
    return (
        readTrackRemovalEdits(action, effect, actions, context) ??
        readAutomationEdits(action, effect, actions, context) ??
        readUnclassifiedEdits(action, effect, context)
    );
}
