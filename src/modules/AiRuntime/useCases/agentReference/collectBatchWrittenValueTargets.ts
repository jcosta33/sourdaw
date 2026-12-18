import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { type WorkflowCapabilityId } from '../../models/WorkflowCapability';

import { collectOtherActionTrackIds } from './collectOtherActionTrackIds';
import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

export type WrittenValueTarget = {
    value: string;
    instruction?: AgentReferenceTextRange;
};

type BatchCallShape = { name: string; arguments: Readonly<Record<string, unknown>> };

type CollectBatchWrittenValueTargetsInput<Call extends BatchCallShape, Scope> = {
    calls: readonly Call[];
    catalog: GroundingCatalog;
    compilerTargetOverridesByCallIndex: ReadonlyMap<number, unknown> | undefined;
    context: ProjectContext;
    getInstructionRange: (scope: Scope | null) => AgentReferenceTextRange | undefined;
    getStatedNames: (calls: readonly Call[]) => readonly string[];
    getValueTexts: (call: Call) => readonly string[];
    prompt: string;
    resolveActionPromptScope: (params: {
        actionName: string;
        actionOrdinal: number;
        assertedArguments: Readonly<Record<string, unknown>>;
        catalog: GroundingCatalog;
        compilerExpandedTargets: boolean;
        context: ProjectContext;
        otherActionTrackIds?: ReadonlySet<string>;
        plannedActionNames: readonly string[];
        prompt: string;
        ranges: string[];
        sameActionAssertedArguments: readonly Readonly<Record<string, unknown>>[];
        sameActionCallCount: number;
        statedNames: readonly string[];
        workflowCapabilityId?: WorkflowCapabilityId;
    }) => Scope | null;
    stripBinding: (call: Call) => Call;
    transformCallCount: number;
    workflowCapabilityId: WorkflowCapabilityId | undefined;
};

/**
 * Collects every batch call's written value strings together with that writing call's instruction
 * range (when known), plus the deduplicated batch-wide list of written strings.
 */
export function collectBatchWrittenValueTargets<Call extends BatchCallShape, Scope>(
    input: CollectBatchWrittenValueTargetsInput<Call, Scope>
): { valueTexts: string[]; writtenValueTargets: WrittenValueTarget[] } {
    const {
        calls,
        catalog,
        compilerTargetOverridesByCallIndex,
        context,
        getInstructionRange,
        getStatedNames,
        getValueTexts,
        prompt,
        resolveActionPromptScope,
        stripBinding,
        transformCallCount,
        workflowCapabilityId,
    } = input;
    const plannedActionNames = calls.map((candidate) => candidate.name);
    const statedNames = getStatedNames(calls);
    const writtenValueTargets: WrittenValueTarget[] = [];
    const valueTexts = new Set<string>();
    for (const [index, call] of calls.entries()) {
        const values = getValueTexts(call);
        if (values.length === 0) {
            continue;
        }
        const sameActionCalls = calls.filter((candidate) => candidate.name === call.name);
        const actionOrdinal = calls.slice(0, index).filter((candidate) => candidate.name === call.name).length;
        const scopeInput: Parameters<typeof resolveActionPromptScope>[0] = {
            actionName: call.name,
            actionOrdinal,
            assertedArguments: stripBinding(call).arguments,
            catalog,
            compilerExpandedTargets:
                index < transformCallCount || compilerTargetOverridesByCallIndex?.get(index) !== undefined,
            context,
            otherActionTrackIds: collectOtherActionTrackIds(calls, call.name),
            plannedActionNames,
            prompt,
            ranges: [],
            sameActionAssertedArguments: sameActionCalls.map((candidate) => candidate.arguments),
            sameActionCallCount: sameActionCalls.length,
            statedNames,
        };
        if (workflowCapabilityId !== undefined) {
            scopeInput.workflowCapabilityId = workflowCapabilityId;
        }
        const scope = resolveActionPromptScope(scopeInput);
        const instruction = getInstructionRange(scope);
        for (const value of values) {
            valueTexts.add(value);
            writtenValueTargets.push(instruction === undefined ? { value } : { value, instruction });
        }
    }
    return { valueTexts: [...valueTexts], writtenValueTargets };
}
