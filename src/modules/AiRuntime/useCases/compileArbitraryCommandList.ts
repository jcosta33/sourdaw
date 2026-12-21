import { getMidiTransform } from '#/modules/Command/stores';
import {
    getExecutableAppActionGroundingRules,
    isProviderWithheldAppActionType,
} from '#/modules/Command/useCases';

import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { type ProjectContext } from '../models/ProjectContext';
import {
    parseSemanticCommandList,
    SEMANTIC_COMMAND_LIST_MAX_COMMANDS,
    SEMANTIC_COMMAND_LIST_MAX_CREATIONS,
    SEMANTIC_COMMAND_LIST_MAX_EXPANDED_COMMANDS,
    SEMANTIC_COMMAND_LIST_MAX_REPEAT,
    type SemanticCommandListItem,
} from '../models/SemanticCommandList';
import { collectSemanticCommandListCandidates } from '../services/semanticCommandListCandidates';
import { containsMidiNoteEditCall } from '../transformers/containsMidiNoteEditCall';
import { normalizeAgentPlanProposal } from '../transformers/normalizeAgentPlanProposal';
import { type ToolCallResult } from '../transformers/toolCallParser';

import { admitSelectiveMidiEdit } from './admitSelectiveMidiEdit';
import {
    BATCH_LOCAL_BINDING_PATTERN,
    BATCH_LOCAL_BINDING_PRODUCER_NAMES,
    PROJECT_OBJECT_CREATING_COMMANDS,
    resolveBatchLocalBindingProducer,
} from './agentReference/batchLocalBindingProducers';
import {
    type ArbitraryCommandListCompilation,
    type ArbitraryCommandListSelectorEvidence,
    type ArbitraryCommandListSetSelector,
    type CompiledItemEvidence,
    type DeclaredBatchLocalProducer,
    type ExecutableAppActionGroundingRules,
    type RejectedCompilation,
} from './arbitraryCommandList/arbitraryCommandListTypes';
import { compileMidiTransformItem } from './arbitraryCommandList/commandListMidiTransform';
import { compileSelectedCommandListItem } from './arbitraryCommandList/commandListSelector';
import { admitCommandListTargets } from './arbitraryCommandList/commandListTargetAdmission';
import { checkCommandWriteConflict } from './arbitraryCommandList/commandListWriteConflict';
import { CANONICAL_ROLE_TO_RECIPE_ROLE } from './canonicalRoleFamilies';

export type {
    ArbitraryCommandListCompilation,
    ArbitraryCommandListDirectTargetEvidence,
    ArbitraryCommandListEvidence,
    ArbitraryCommandListSelectorEvidence,
    ArbitraryCommandListSetSelector,
} from './arbitraryCommandList/arbitraryCommandListTypes';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
}

function isSafeId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function containsForbiddenProviderAuthority(value: unknown): boolean {
    if (!isRecord(value)) {
        return Array.isArray(value) && value.some(containsForbiddenProviderAuthority);
    }
    return Object.entries(value).some(
        ([key, nested]) =>
            /approval|token|expected(?:state)?|revision/iu.test(key) || containsForbiddenProviderAuthority(nested)
    );
}

function parseIdList(value: unknown, label: string): string[] | RejectedCompilation {
    if (!Array.isArray(value) || value.length > SEMANTIC_COMMAND_LIST_MAX_COMMANDS) {
        return { status: 'rejected', reason: `${label} must contain bounded stable IDs.` };
    }
    const ids: string[] = [];
    for (const entry of value) {
        if (!isSafeId(entry)) {
            return { status: 'rejected', reason: `${label} must contain bounded stable IDs.` };
        }
        if (ids.includes(entry)) {
            return { status: 'rejected', reason: `${label} contains duplicate stable IDs.` };
        }
        ids.push(entry);
    }
    return ids;
}

/** Admits a provider-named command only when the catalog executes it and it is not withheld from provider-authored lists. */
function readAdmittedCatalogRules(name: string): ExecutableAppActionGroundingRules | RejectedCompilation {
    const rules = getExecutableAppActionGroundingRules(name);
    if (rules === null) {
        return { status: 'rejected', reason: `Structured command ${name} is not an executable catalog command.` };
    }
    if (isProviderWithheldAppActionType(name)) {
        return { status: 'rejected', reason: `Structured command ${name} is withheld from agent proposals.` };
    }
    return rules;
}

function stableTopologicalSort(
    items: readonly SemanticCommandListItem[]
): { status: 'accepted'; items: SemanticCommandListItem[] } | RejectedCompilation {
    const dependencies = new Map<string, string[]>();
    for (const item of items) {
        const id = item.id;
        if (!isSafeId(id) || dependencies.has(id)) {
            return {
                status: 'rejected',
                reason: 'Structured command list item IDs must be unique stable identifiers.',
            };
        }
        const dependsOn =
            item.dependsOn === undefined ? [] : parseIdList(item.dependsOn, 'Structured command dependencies');
        if ('status' in dependsOn) {
            return dependsOn;
        }
        dependencies.set(id, dependsOn);
    }
    if ([...dependencies.values()].some((itemDependencies) => itemDependencies.some((id) => !dependencies.has(id)))) {
        return { status: 'rejected', reason: 'Structured command list has an unknown dependency.' };
    }
    const remaining = new Set(items.map((item) => item.id));
    const sorted: SemanticCommandListItem[] = [];
    while (remaining.size > 0) {
        const next = items.find(
            (item) => remaining.has(item.id) && (dependencies.get(item.id) ?? []).every((id) => !remaining.has(id))
        );
        if (next === undefined) {
            return { status: 'rejected', reason: 'Structured command list has a cyclic dependency.' };
        }
        sorted.push(next);
        remaining.delete(next.id);
    }
    return { status: 'accepted', items: sorted };
}

/**
 * A `$binding` names one created object, so its item must compile to exactly one creation: a
 * producer command, no repetition, and either no selector or one resolving exactly one target —
 * which is the only way a created object can be placed on an object the batch did not create.
 */
function getDeclaredBatchLocalBinding(
    item: SemanticCommandListItem,
    repeat: number
): string | RejectedCompilation | null {
    const binding = item.arguments.binding;
    if (binding === undefined) {
        return null;
    }
    if (
        !BATCH_LOCAL_BINDING_PRODUCER_NAMES.has(item.name) ||
        typeof binding !== 'string' ||
        !BATCH_LOCAL_BINDING_PATTERN.test(binding) ||
        (item.selector !== undefined &&
            (!('exactly' in item.selector.quantity) || item.selector.quantity.exactly !== 1)) ||
        repeat !== 1
    ) {
        return { status: 'rejected', reason: 'Batch-local binding producer is not one bounded creation item.' };
    }
    return binding;
}

/**
 * Records the object a bound item creates under its binding, so every later reader — target
 * validation, `dependsTransitivelyOn`, and the grounding bridge — reaches it the same way whether
 * the item named its host directly or resolved it through a selector.
 */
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

/**
 * Turns the provider's bounded semantic list into ordinary registered commands.
 * The provider never receives generated IDs, state guards, approval authority, or
 * a per-target execution turn; the snapshot is resolved exactly once here.
 */
function isToolCallResult(value: unknown): value is ToolCallResult {
    return isRecord(value) && typeof value.name === 'string';
}

/**
 * The creation budget, applied wherever a proposal reaches commands. Both proposal forms answer to
 * it: a budget one form does not check is a budget a provider can choose its way past.
 */
function rejectOverCreationBudget(commands: readonly ToolCallResult[]): RejectedCompilation | null {
    const creationCount = commands.filter((command) => PROJECT_OBJECT_CREATING_COMMANDS.has(command.name)).length;
    return creationCount > SEMANTIC_COMMAND_LIST_MAX_CREATIONS
        ? {
              status: 'rejected',
              reason: `Semantic command list creates more than ${String(SEMANTIC_COMMAND_LIST_MAX_CREATIONS)} project objects`,
          }
        : null;
}

type CommandListCompilationInput = {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    revision: string;
    creativeAuthority?: CreativeRequestAuthority;
    musicalReadProof?: Parameters<typeof admitSelectiveMidiEdit>[0]['proof'];
};

function validateUnstructuredCalls(
    input: CommandListCompilationInput,
    proposalArguments: unknown
): ArbitraryCommandListCompilation {
    if (containsMidiNoteEditCall(input.calls)) {
        return { status: 'rejected', reason: 'Selective MIDI editing requires one structured command list item.' };
    }
    const directCommands = isRecord(proposalArguments) ? proposalArguments.commands : undefined;
    const directRejection = Array.isArray(directCommands)
        ? rejectOverCreationBudget(directCommands.filter(isToolCallResult))
        : null;
    if (directRejection !== null) {
        return directRejection;
    }
    return { status: 'accepted', calls: [...input.calls], evidence: [], snapshotRevision: input.revision };
}

export function compileArbitraryCommandList(input: CommandListCompilationInput): ArbitraryCommandListCompilation {
    const proposalCalls = input.calls.filter((call) => call.name === 'command.batch.propose');
    // Everything below reads one proposal. Accepting a turn that carried two would apply the budget
    // and the target rules to the first and let the second through unexamined.
    if (proposalCalls.length > 1) {
        return { status: 'rejected', reason: 'Provider returned more than one command batch proposal in one turn.' };
    }
    const [proposal] = proposalCalls;
    const proposalArguments = proposal?.arguments;
    if (!isRecord(proposalArguments) || proposalArguments.list === undefined) {
        return validateUnstructuredCalls(input, proposalArguments);
    }
    if (input.revision.length === 0) {
        return {
            status: 'rejected',
            reason: 'Structured command list requires a revision-bearing immutable project snapshot.',
        };
    }
    if (input.creativeAuthority !== undefined && input.creativeAuthority.revision !== input.revision) {
        return {
            status: 'rejected',
            reason: 'Structured command list creative authority was admitted against a different project snapshot.',
        };
    }
    if (!hasOnlyKeys(proposalArguments, ['list', 'plan']) || !isRecord(proposalArguments.list)) {
        return {
            status: 'rejected',
            reason: 'Structured command list does not match the versioned application contract.',
        };
    }
    const plan = normalizeAgentPlanProposal(proposalArguments.plan);
    const parsedList = parseSemanticCommandList(proposalArguments.list);
    if (parsedList.status === 'rejected') {
        return parsedList;
    }
    const sortedItems = stableTopologicalSort(parsedList.value.items);
    if (sortedItems.status === 'rejected') {
        return sortedItems;
    }
    const items = sortedItems.items;
    const midiEditAdmission = admitSelectiveMidiEdit({
        items,
        callCount: input.calls.length,
        proof: input.musicalReadProof,
        authority: input.creativeAuthority,
        revision: input.revision,
    });
    if (midiEditAdmission.status === 'rejected') {
        return midiEditAdmission;
    }

    const candidates = collectSemanticCommandListCandidates({
        context: input.context,
        roleFamilyByCanonicalRole: CANONICAL_ROLE_TO_RECIPE_ROLE,
    });
    const commands: ToolCallResult[] = [];
    const evidence: ArbitraryCommandListSelectorEvidence[] = [];
    const compiledItems: CompiledItemEvidence[] = [];
    const orderedTargetIds: string[] = [];
    const targetCommandArguments = new Map<string, string>();
    const mutationResourceWrites = new Map<string, { destructive: boolean }>();
    const canonicalCommandIndexByKey = new Map<string, number>();
    const itemsById = new Map(items.map((item) => [item.id, item]));
    const producersByBinding = new Map<string, DeclaredBatchLocalProducer>();
    const expandedMidiTransforms: string[] = [];
    const setSelectors: ArbitraryCommandListSetSelector[] = [];

    for (const item of items) {
        const commandStart = commands.length;
        if (containsForbiddenProviderAuthority(item.arguments)) {
            return { status: 'rejected', reason: 'Provider supplied application-owned authority or expected state.' };
        }
        if (getMidiTransform(item.name) !== undefined) {
            const transformDependsOn =
                item.dependsOn === undefined ? [] : parseIdList(item.dependsOn, 'Structured command dependencies');
            if ('status' in transformDependsOn) {
                return transformDependsOn;
            }
            const expansion = compileMidiTransformItem({
                commandStart,
                context: input.context,
                dependsOn: transformDependsOn,
                item,
                itemsById,
                mutationResourceWrites,
                producersByBinding,
                targetCommandArguments,
            });
            if (expansion.status === 'rejected') {
                return expansion;
            }
            commands.push(...expansion.commands);
            // A batch carrying a transform cannot be split into successive batches, so it is held to
            // one batch here rather than admitted to an expansion the split would refuse.
            if (commands.length > SEMANTIC_COMMAND_LIST_MAX_COMMANDS) {
                return {
                    status: 'rejected',
                    reason: 'Structured command list exceeds the application command budget.',
                };
            }
            compiledItems.push(expansion.itemEvidence);
            expandedMidiTransforms.push(item.name);
            continue;
        }
        const rules = readAdmittedCatalogRules(item.name);
        if ('status' in rules) {
            return rules;
        }
        const dependsOn =
            item.dependsOn === undefined ? [] : parseIdList(item.dependsOn, 'Structured command dependencies');
        if ('status' in dependsOn) {
            return dependsOn;
        }
        const repeat = item.repeat?.count ?? 1;
        if (repeat < 1 || repeat > SEMANTIC_COMMAND_LIST_MAX_REPEAT) {
            return { status: 'rejected', reason: 'Structured command repetition exceeds the application bound.' };
        }
        const declaredBinding = getDeclaredBatchLocalBinding(item, repeat);
        if (isRecord(declaredBinding) && 'status' in declaredBinding) {
            return declaredBinding;
        }
        if (typeof declaredBinding === 'string' && producersByBinding.has(declaredBinding)) {
            return { status: 'rejected', reason: `Duplicate batch-local binding: ${declaredBinding}` };
        }
        if (item.selector === undefined) {
            const declaredCommandIdentities: string[] = [];
            let omittedCommandCount = 0;
            const representativeCommandIndexes: number[] = [];
            const targetValidation = admitCommandListTargets({
                context: input.context,
                item,
                itemsById,
                producersByBinding,
                admittedMidiEditClipId: midiEditAdmission.clipId,
                targetRules: rules.targetRules,
            });
            if (targetValidation.status === 'rejected') {
                return targetValidation;
            }
            for (let occurrence = 0; occurrence < repeat; occurrence += 1) {
                const command = { name: item.name, arguments: { ...item.arguments } };
                const writeCheck = checkCommandWriteConflict({
                    command,
                    context: input.context,
                    mutationIdempotent: rules.mutationIdempotent,
                    mutationIdentityRules: rules.mutationIdentityRules,
                    producersByBinding,
                    targetRules: rules.targetRules,
                    mutationResourceWrites,
                    targetCommandArguments,
                });
                if (writeCheck.status === 'rejected') {
                    return writeCheck;
                }
                const { commandKey } = writeCheck;
                declaredCommandIdentities.push(commandKey);
                const canonicalCommandIndex = canonicalCommandIndexByKey.get(commandKey);
                if (rules.mutationIdempotent && canonicalCommandIndex !== undefined) {
                    omittedCommandCount += 1;
                    representativeCommandIndexes.push(canonicalCommandIndex);
                    continue;
                }
                const commandIndex = commands.length;
                canonicalCommandIndexByKey.set(commandKey, commandIndex);
                representativeCommandIndexes.push(commandIndex);
                commands.push(command);
            }
            if (commands.length > SEMANTIC_COMMAND_LIST_MAX_EXPANDED_COMMANDS) {
                return {
                    status: 'rejected',
                    reason: 'Structured command list exceeds the application command budget.',
                };
            }
            compiledItems.push({
                canonicalStableIds: [],
                declaredCommandIdentities,
                itemId: item.id,
                commandName: item.name,
                dependsOn,
                declaredCommandCount: repeat,
                omittedCommandCount,
                representativeCommandIndexes,
                stableIds: [],
                commandStart,
                commandCount: commands.length - commandStart,
            });
            if (typeof declaredBinding === 'string') {
                const registration = registerDeclaredBatchLocalProducer({
                    arguments: item.arguments,
                    binding: declaredBinding,
                    context: input.context,
                    item,
                    producersByBinding,
                });
                if (registration !== null) {
                    return registration;
                }
            }
            continue;
        }
        const selector = item.selector;
        const selectorRejection = compileSelectedCommandListItem({
            canonicalCommandIndexByKey,
            candidates,
            commandStart,
            commands,
            compiledItems,
            context: input.context,
            declaredBinding: typeof declaredBinding === 'string' ? declaredBinding : null,
            dependsOn,
            evidence,
            item,
            itemsById,
            mutationResourceWrites,
            orderedTargetIds,
            producersByBinding,
            repeat,
            rules,
            selector,
            setSelectors,
            targetCommandArguments,
        });
        if (selectorRejection !== null) {
            return selectorRejection;
        }
    }
    const creationRejection = rejectOverCreationBudget(commands);
    if (creationRejection) {
        return creationRejection;
    }
    return {
        status: 'accepted',
        snapshotRevision: input.revision,
        evidence,
        ...(plan !== null && commands.length > SEMANTIC_COMMAND_LIST_MAX_COMMANDS ? { setSelectors } : {}),
        compilerEvidence:
            plan === null
                ? undefined
                : {
                      schemaVersion: 1,
                      snapshotRevision: input.revision,
                      providerKnownTargetIds: [...orderedTargetIds],
                      selectors: structuredClone(evidence),
                      items: structuredClone(compiledItems),
                      commands: structuredClone(commands),
                      creativeAuthorityId: input.creativeAuthority?.authorityId ?? null,
                      expandedMidiTransforms: [...expandedMidiTransforms],
                  },
        calls: input.calls.map((call) =>
            call === proposal ? { name: call.name, arguments: { plan: proposalArguments.plan, commands } } : call
        ),
    };
}
