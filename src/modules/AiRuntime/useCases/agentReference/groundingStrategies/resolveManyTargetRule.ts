import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { groundMoveClipsPlacements, type GroundMoveClipsResolvers } from './groundMoveClipsPlacements';
import { type ActionPromptScope } from './promptScope';

type TargetCapability = NonNullable<
    ReturnType<typeof getExecutableAppActionGroundingRules>
>['targetRules'][number]['capability'];

type ResolveManyTargetRuleInput = {
    actionName: string;
    actionScope: ActionPromptScope;
    argument: string;
    assertedValue: unknown;
    capability: TargetCapability;
    context: ProjectContext;
    dependencyId: unknown;
    prompt: string;
    risk: GroundMoveClipsResolvers['risk'];
    resolveReferenceArray: (input: {
        assertedIds: unknown;
        capability: TargetCapability;
        context: ProjectContext;
        dependencyId?: unknown;
        prompt: string;
        risk: GroundMoveClipsResolvers['risk'];
    }) => { status: 'resolved'; ids: string[] } | { status: 'rejected'; reason?: string };
    resolveDestinationTrack: GroundMoveClipsResolvers['resolveDestinationTrack'];
};

type ResolveManyTargetRuleResult = { status: 'resolved'; value: unknown } | { status: 'rejected'; reason: string };

/**
 * Grounds one `cardinality: 'many'` target rule: `moveClips.moves` uses placement grounding (clips, single direct
 * destination track, and anchor beat with preserved offsets); every other array target delegates to reference array
 * resolution.
 */
export function resolveManyTargetRule(input: ResolveManyTargetRuleInput): ResolveManyTargetRuleResult {
    if (input.actionName === 'moveClips' && input.argument === 'moves') {
        const result = groundMoveClipsPlacements(input.actionScope, input.assertedValue, input.context, {
            risk: input.risk,
            resolveClipIds: input.resolveReferenceArray,
            resolveDestinationTrack: input.resolveDestinationTrack,
        });
        if (result.status === 'rejected') {
            return result;
        }
        return { status: 'resolved', value: result.moves };
    }

    const result = input.resolveReferenceArray({
        assertedIds: input.assertedValue,
        capability: input.capability,
        context: input.context,
        dependencyId: input.dependencyId,
        prompt: input.prompt,
        risk: input.risk,
    });
    if (result.status === 'rejected') {
        if (result.reason === 'ambiguous-target') {
            return { status: 'rejected', reason: `Target ${input.argument} is ambiguous in the user request` };
        }
        if (result.reason === 'asserted-target-mismatch') {
            return {
                status: 'rejected',
                reason: `Provider target ${input.argument} does not match the exactly grounded project references`,
            };
        }
        return { status: 'rejected', reason: `Target ${input.argument} is not grounded in the user request` };
    }
    return { status: 'resolved', value: result.ids };
}
