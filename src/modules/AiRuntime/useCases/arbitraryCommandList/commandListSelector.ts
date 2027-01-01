import { isYeastProcessorActionType } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import {
    type BulkSetReplaySelector,
    type SemanticCommandListItem,
    type SemanticCommandListSelector,
    SEMANTIC_COMMAND_LIST_MAX_EXPANDED_COMMANDS,
} from '../../models/SemanticCommandList';
import {
    resolveSemanticCommandListSelector,
    type SemanticCommandListCandidate,
} from '../../services/semanticCommandListCandidates';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import {
    CAPABILITIES_REQUIRING_CONCRETE_DEPENDENCY,
    resolveBatchLocalBindingProducer,
} from '../batchBindings/batchLocalBindingProducers';
import { isAgentReferenceCapabilityCandidate } from '../batchBindings/isAgentReferenceCapabilityCandidate';
import { CANONICAL_ROLE_TO_RECIPE_ROLE } from '../canonicalRoleFamilies';

import {
    type ArbitraryCommandListDirectTargetEvidence,
    type ArbitraryCommandListSelectorEvidence,
    type ArbitraryCommandListSetSelector,
    type CompiledItemEvidence,
    type DeclaredBatchLocalProducer,
    type ExecutableAppActionGroundingRules,
    type ExecutableAppActionTargetRule,
    type RejectedCompilation,
} from './arbitraryCommandListTypes';
import { admitCommandListTargets } from './commandListTargetAdmission';
import { checkCommandWriteConflict } from './commandListWriteConflict';

function compileCommandListSelector(input: {
    candidates: readonly SemanticCommandListCandidate[];
    context: ProjectContext;
    selector: SemanticCommandListSelector;
    itemId: string;
}): { stableIds: string[]; evidence: ArbitraryCommandListSelectorEvidence } | RejectedCompilation {
    const resolution = resolveSemanticCommandListSelector({
        candidates: input.candidates,
        context: input.context,
        itemId: input.itemId,
        roleFamilyByCanonicalRole: CANONICAL_ROLE_TO_RECIPE_ROLE,
        selector: input.selector,
    });
    if (resolution.status === 'rejected') {
        const rejection: RejectedCompilation = { status: 'rejected', reason: resolution.reason };
        if (resolution.detail !== undefined) {
            rejection.detail = {
                kind: resolution.detail.kind,
                itemId: input.itemId,
                entity: input.selector.entity,
                resolvedCount: resolution.detail.resolvedCount,
                expectedCount: resolution.detail.expectedCount,
                candidateIds: resolution.detail.candidateIds,
            };
        }
        return rejection;
    }
    const { stableIds } = resolution;
    const explicitlyExcludedIds = input.selector.excludeIds ?? [];
    const evidence: ArbitraryCommandListSelectorEvidence = {
        itemId: input.itemId,
        stableIds,
        excludedIds: [...explicitlyExcludedIds],
        protectedExclusions: [],
        preconditions: stableIds.map((stableId) => {
            const candidate = input.candidates.find((entry) => entry.id === stableId);
            return { stableId, fingerprint: JSON.stringify(candidate) };
        }),
    };
    if (input.selector.match !== undefined) {
        evidence.predicate = {
            entity: input.selector.entity,
            where: input.selector.where,
            match: input.selector.match,
            condition: input.selector.condition,
            excludeIds: input.selector.excludeIds,
            quantity: input.selector.quantity,
        };
    }
    if (input.selector.where !== undefined) {
        evidence.where = structuredClone(input.selector.where);
    }
    return { stableIds, evidence };
}

function toBulkSetReplaySelector(selector: SemanticCommandListSelector): BulkSetReplaySelector {
    const replaySelector: BulkSetReplaySelector = { entity: selector.entity };
    if (selector.where !== undefined) {
        replaySelector.where = structuredClone(selector.where);
    }
    if (selector.condition !== undefined) {
        replaySelector.condition = {
            field: selector.condition.field,
            equals: selector.condition.equals,
        };
    }
    if (selector.match !== undefined) {
        replaySelector.match = structuredClone(selector.match);
    }
    if (selector.excludeIds !== undefined) {
        replaySelector.excludeIds = [...selector.excludeIds];
    }
    return replaySelector;
}

function isResolvedSelectorTargetValid(input: {
    context: ProjectContext;
    directTargetsByArgument: ReadonlyMap<string, readonly string[]>;
    resolvedStableIds: readonly string[];
    targetRule: ExecutableAppActionTargetRule;
}): boolean {
    let selectorDependencyIds: readonly string[] = [];
    if (input.targetRule.dependsOn !== undefined) {
        selectorDependencyIds = input.directTargetsByArgument.get(input.targetRule.dependsOn) ?? [];
    }
    if (
        input.targetRule.dependsOn !== undefined &&
        selectorDependencyIds.length === 0 &&
        CAPABILITIES_REQUIRING_CONCRETE_DEPENDENCY.has(input.targetRule.capability)
    ) {
        return false;
    }
    const allEligible = input.resolvedStableIds.every((stableId) =>
        (selectorDependencyIds.length === 0 ? [undefined] : selectorDependencyIds).every((dependencyId) =>
            isAgentReferenceCapabilityCandidate({
                capability: input.targetRule.capability,
                context: input.context,
                dependencyId,
                id: stableId,
            })
        )
    );
    if (!allEligible) {
        return false;
    }
    const { distinctFrom } = input.targetRule;
    if (distinctFrom === undefined) {
        return true;
    }
    return !input.resolvedStableIds.some((stableId) =>
        (input.directTargetsByArgument.get(distinctFrom) ?? []).includes(stableId)
    );
}

function appendSelectedTargetCommands(input: {
    canonicalCommandIndexByKey: Map<string, number>;
    canonicalStableIds: string[];
    commands: ToolCallResult[];
    context: ProjectContext;
    declaredCommandIdentities: string[];
    item: SemanticCommandListItem;
    mutationResourceWrites: Map<string, { destructive: boolean }>;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    repeat: number;
    resolvedStableIds: readonly string[];
    rules: ExecutableAppActionGroundingRules;
    selector: SemanticCommandListSelector;
    targetCommandArguments: Map<string, string>;
    targetRule: ExecutableAppActionTargetRule;
}): { omittedCommandCount: number; representativeCommandIndexes: number[] } | RejectedCompilation {
    let omittedCommandCount = 0;
    const representativeCommandIndexes: number[] = [];
    const selectedArgumentValues: Array<string | string[]> =
        input.targetRule.cardinality === 'many' ? [[...input.resolvedStableIds]] : [...input.resolvedStableIds];
    for (const selectedTarget of selectedArgumentValues) {
        for (let occurrence = 0; occurrence < input.repeat; occurrence += 1) {
            const command = {
                name: input.item.name,
                arguments: { ...input.item.arguments, [input.selector.targetArgument]: selectedTarget },
            };
            const writeCheck = checkCommandWriteConflict({
                command,
                context: input.context,
                mutationIdempotent: input.rules.mutationIdempotent,
                mutationIdentityRules: input.rules.mutationIdentityRules,
                producersByBinding: input.producersByBinding,
                targetRules: input.rules.targetRules,
                mutationResourceWrites: input.mutationResourceWrites,
                targetCommandArguments: input.targetCommandArguments,
                targetLabel: input.resolvedStableIds.join(','),
            });
            if (writeCheck.status === 'rejected') {
                return writeCheck;
            }
            const { commandKey } = writeCheck;
            input.declaredCommandIdentities.push(commandKey);
            const canonicalCommandIndex = input.canonicalCommandIndexByKey.get(commandKey);
            if (input.rules.mutationIdempotent && canonicalCommandIndex !== undefined) {
                omittedCommandCount += 1;
                representativeCommandIndexes.push(canonicalCommandIndex);
                continue;
            }
            const commandIndex = input.commands.length;
            input.canonicalCommandIndexByKey.set(commandKey, commandIndex);
            representativeCommandIndexes.push(commandIndex);
            if (input.targetRule.cardinality === 'many') {
                input.canonicalStableIds.push(...input.resolvedStableIds);
            } else {
                input.canonicalStableIds.push(selectedTarget as string);
            }
            input.commands.push(command);
        }
    }
    return { omittedCommandCount, representativeCommandIndexes };
}

function registerDeclaredBatchLocalProducer(input: {
    arguments: Readonly<Record<string, unknown>>;
    binding: string;
    context: ProjectContext;
    item: SemanticCommandListItem;
    producersByBinding: Map<string, DeclaredBatchLocalProducer>;
}): RejectedCompilation | null {
    const producer = resolveBatchLocalBindingProducer({
        arguments: input.arguments,
        context: input.context,
        name: input.item.name,
        producersByBinding: input.producersByBinding,
    });
    if (producer === null) {
        return {
            status: 'rejected',
            reason: `Batch-local binding producer does not create a typed object: ${input.binding}`,
        };
    }
    input.producersByBinding.set(input.binding, { ...producer, itemId: input.item.id });
    return null;
}

type CompileSelectedCommandListItemInput = {
    canonicalCommandIndexByKey: Map<string, number>;
    candidates: readonly SemanticCommandListCandidate[];
    commandStart: number;
    commands: ToolCallResult[];
    compiledItems: CompiledItemEvidence[];
    context: ProjectContext;
    declaredBinding: string | null;
    dependsOn: string[];
    evidence: ArbitraryCommandListSelectorEvidence[];
    item: SemanticCommandListItem;
    itemsById: ReadonlyMap<string, SemanticCommandListItem>;
    mutationResourceWrites: Map<string, { destructive: boolean }>;
    orderedTargetIds: string[];
    producersByBinding: Map<string, DeclaredBatchLocalProducer>;
    repeat: number;
    rules: ExecutableAppActionGroundingRules;
    selector: SemanticCommandListSelector;
    setSelectors: ArbitraryCommandListSetSelector[];
    targetCommandArguments: Map<string, string>;
};

type SelectedCommandTargetResolution =
    | {
          resolved: { stableIds: string[]; evidence: ArbitraryCommandListSelectorEvidence };
          targetRule: ExecutableAppActionTargetRule;
          targetValidation: {
              status: 'accepted';
              directTargets: ArbitraryCommandListDirectTargetEvidence[];
          };
      }
    | RejectedCompilation;

function recordOrderedSelectorTargetIds(input: {
    directTargetsByArgument: ReadonlyMap<string, readonly string[]>;
    orderedTargetIds: string[];
    resolvedStableIds: readonly string[];
    selectorTargetArgument: string;
    targetRules: readonly ExecutableAppActionTargetRule[];
}): void {
    for (const rule of input.targetRules) {
        let stableIds: readonly string[] = input.directTargetsByArgument.get(rule.argument) ?? [];
        if (rule.argument === input.selectorTargetArgument) {
            stableIds = input.resolvedStableIds;
        }
        for (const stableId of stableIds) {
            if (!input.orderedTargetIds.includes(stableId)) {
                input.orderedTargetIds.push(stableId);
            }
        }
    }
}

function resolveSelectedCommandTargets(input: CompileSelectedCommandListItemInput): SelectedCommandTargetResolution {
    const targetRule = input.rules.targetRules.find((rule) => rule.argument === input.selector.targetArgument);
    if (targetRule === undefined) {
        return {
            status: 'rejected',
            reason: 'Bulk selector is incompatible with the discovered command target contract.',
        };
    }
    if (input.selector.targetArgument in input.item.arguments) {
        return { status: 'rejected', reason: 'Provider may not supply target IDs for a semantic bulk selector.' };
    }
    const resolved = compileCommandListSelector({
        candidates: input.candidates,
        context: input.context,
        selector: input.selector,
        itemId: input.item.id,
    });
    if ('status' in resolved) {
        return resolved;
    }
    if (isYeastProcessorActionType(input.item.name) && resolved.stableIds.length !== 1) {
        return { status: 'rejected', reason: 'A Yeast processor command must resolve exactly one rack.' };
    }
    const targetValidation = admitCommandListTargets({
        context: input.context,
        item: input.item,
        itemsById: input.itemsById,
        producersByBinding: input.producersByBinding,
        selectorArgument: input.selector.targetArgument,
        selectorStableIds: resolved.stableIds,
        targetRules: input.rules.targetRules,
    });
    if (targetValidation.status === 'rejected') {
        return targetValidation;
    }
    const directTargetsByArgument = new Map(
        targetValidation.directTargets.map((directTarget) => [directTarget.argument, directTarget.stableIds])
    );
    if (
        !isResolvedSelectorTargetValid({
            context: input.context,
            directTargetsByArgument,
            resolvedStableIds: resolved.stableIds,
            targetRule,
        })
    ) {
        return {
            status: 'rejected',
            reason: 'Bulk selector resolved a target outside the command capability contract.',
        };
    }
    input.evidence.push(resolved.evidence);
    recordOrderedSelectorTargetIds({
        directTargetsByArgument,
        orderedTargetIds: input.orderedTargetIds,
        resolvedStableIds: resolved.stableIds,
        selectorTargetArgument: input.selector.targetArgument,
        targetRules: input.rules.targetRules,
    });
    if (input.repeat > 1 && !input.rules.mutationIdempotent) {
        return {
            status: 'rejected',
            reason: `Structured command repetition is not safely composable: ${input.item.name}`,
        };
    }
    return { targetRule, resolved, targetValidation };
}

export function compileSelectedCommandListItem(input: CompileSelectedCommandListItemInput): RejectedCompilation | null {
    const selected = resolveSelectedCommandTargets(input);
    if ('status' in selected) {
        return selected;
    }
    const { targetRule, resolved, targetValidation } = selected;
    const canonicalStableIds: string[] = [];
    const declaredCommandIdentities: string[] = [];
    const selection = appendSelectedTargetCommands({
        canonicalCommandIndexByKey: input.canonicalCommandIndexByKey,
        canonicalStableIds,
        commands: input.commands,
        context: input.context,
        declaredCommandIdentities,
        item: input.item,
        mutationResourceWrites: input.mutationResourceWrites,
        producersByBinding: input.producersByBinding,
        repeat: input.repeat,
        resolvedStableIds: resolved.stableIds,
        rules: input.rules,
        selector: input.selector,
        targetCommandArguments: input.targetCommandArguments,
        targetRule,
    });
    if ('status' in selection) {
        return selection;
    }
    const { omittedCommandCount, representativeCommandIndexes } = selection;
    if (input.commands.length > SEMANTIC_COMMAND_LIST_MAX_EXPANDED_COMMANDS) {
        return { status: 'rejected', reason: 'Structured command list exceeds the application command budget.' };
    }
    input.setSelectors.push({ itemId: input.item.id, selector: toBulkSetReplaySelector(input.selector) });
    const itemEvidence: CompiledItemEvidence = {
        canonicalStableIds,
        declaredCommandIdentities,
        itemId: input.item.id,
        commandName: input.item.name,
        dependsOn: input.dependsOn,
        declaredCommandCount: (targetRule.cardinality === 'many' ? 1 : resolved.stableIds.length) * input.repeat,
        omittedCommandCount,
        representativeCommandIndexes,
        stableIds: [...resolved.stableIds],
        commandStart: input.commandStart,
        commandCount: input.commands.length - input.commandStart,
        targetArgument: input.selector.targetArgument,
        targetCapability: targetRule.capability,
    };
    if (targetRule.cardinality === 'many') {
        itemEvidence.targetCardinality = 'many';
    }
    if (targetValidation.directTargets.length > 0) {
        itemEvidence.directTargets = targetValidation.directTargets;
    }
    input.compiledItems.push(itemEvidence);
    if (typeof input.declaredBinding === 'string') {
        const registration = registerDeclaredBatchLocalProducer({
            arguments: { ...input.item.arguments, [input.selector.targetArgument]: resolved.stableIds[0] },
            binding: input.declaredBinding,
            context: input.context,
            item: input.item,
            producersByBinding: input.producersByBinding,
        });
        if (registration !== null) {
            return registration;
        }
    }
    return null;
}
