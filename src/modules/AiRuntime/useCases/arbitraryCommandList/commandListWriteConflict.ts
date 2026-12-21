import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { type ProjectContext } from '../../models/ProjectContext';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { findTargetOwnerTrackIds } from '../agentReference/findTargetOwnerTrackIds';

import {
    type AppDerivedMutationIdentityArgument,
    type AppDerivedMutationIdentityArgumentName,
    type AppDerivedParentTrackTargetCapability,
    type DeclaredBatchLocalProducer,
    type ExecutableAppActionGroundingRules,
    type ExecutableAppActionTargetRule,
    type MutationIdentityRule,
    type RejectedCompilation,
} from './arbitraryCommandListTypes';

function isSafeId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function expandMutationIdentityValues(
    argumentRules: MutationIdentityRule['arguments'],
    arguments_: Readonly<Record<string, unknown>>
): unknown[][] | null {
    let expandedIdentityValues: unknown[][] = [[]];
    for (const argumentRule of argumentRules) {
        const value = arguments_[argumentRule.argument];
        if (argumentRule.cardinality === 'many' && (!Array.isArray(value) || value.length === 0)) {
            return null;
        }
        const values = argumentRule.cardinality === 'many' ? (value as unknown[]) : [value];
        expandedIdentityValues = expandedIdentityValues.flatMap((identityValues) =>
            values.map((entry) => [...identityValues, entry])
        );
    }
    return expandedIdentityValues;
}

function getExpandedMutationIdentityValues(
    rule: MutationIdentityRule,
    arguments_: Readonly<Record<string, unknown>>
): unknown[][] | null {
    if (
        rule.fallbackArguments !== undefined &&
        rule.arguments.some((argumentRule) => arguments_[argumentRule.argument] === undefined)
    ) {
        return expandMutationIdentityValues(rule.fallbackArguments, arguments_);
    }
    const primaryValues = expandMutationIdentityValues(rule.arguments, arguments_);
    return primaryValues;
}

function getMutationWriteIdentities(
    name: string,
    mutationIdentityRules: readonly MutationIdentityRule[],
    arguments_: Readonly<Record<string, unknown>>
): string[] | null {
    if (mutationIdentityRules.length === 0) {
        return [];
    }
    const mutationWriteIdentities: string[] = [];
    for (const rule of mutationIdentityRules) {
        if (rule.resourceReferenceOnly === true) {
            continue;
        }
        const expandedIdentityValues = getExpandedMutationIdentityValues(rule, arguments_);
        if (expandedIdentityValues === null) {
            return null;
        }
        mutationWriteIdentities.push(
            ...expandedIdentityValues.map((mutationIdentity) => canonicalJson({ name, mutationIdentity }))
        );
    }
    return mutationWriteIdentities;
}

function getMutationResourceWriteIdentities(
    mutationIdentityRules: readonly MutationIdentityRule[],
    arguments_: Readonly<Record<string, unknown>>
): Array<{ identity: string; destructive?: false }> | null {
    const resourceWriteIdentities: Array<{ identity: string; destructive?: false }> = [];
    for (const rule of mutationIdentityRules) {
        if (rule.resourceFamily === undefined) {
            continue;
        }
        const expandedIdentityValues = getExpandedMutationIdentityValues(rule, arguments_);
        if (expandedIdentityValues === null) {
            return null;
        }
        resourceWriteIdentities.push(
            ...expandedIdentityValues.map((mutationIdentity) => {
                const write: { identity: string; destructive?: false } = {
                    identity: canonicalJson({ resourceFamily: rule.resourceFamily, mutationIdentity }),
                };
                if (rule.destructive === false) {
                    write.destructive = false;
                }
                return write;
            })
        );
    }
    return resourceWriteIdentities;
}

function findSidechainDeviceTrackId(context: ProjectContext, targetDeviceId: unknown): string | undefined {
    if (typeof targetDeviceId !== 'string') {
        return undefined;
    }
    const deviceTrack = context.tracks.find((track) => track.devices.some((device) => device.id === targetDeviceId));
    return deviceTrack?.id;
}

function readExistingSidechainTargetDeviceIds(
    context: ProjectContext,
    sourceTrackId: unknown,
    targetTrackId: string
): string[] {
    if (typeof sourceTrackId !== 'string') {
        return [];
    }
    return (context.sidechainRoutes ?? [])
        .filter((route) => route.sourceTrackId === sourceTrackId && route.targetTrackId === targetTrackId)
        .map((route) => route.targetDeviceId);
}

function readSupportedSidechainTargetDeviceIds(context: ProjectContext, targetTrackId: string): string[] {
    return (
        context.tracks
            .find((track) => track.id === targetTrackId)
            ?.devices.filter((device) => getSidechainTargetCapability(device.type) !== null)
            .map((device) => device.id) ?? []
    );
}

function readSidechainTargetDeviceId(input: {
    suppliedTargetDeviceId: unknown;
    existingRouteDeviceIds: readonly string[];
    supportedTargetDeviceIds: readonly string[];
}): string | undefined {
    if (typeof input.suppliedTargetDeviceId === 'string') {
        return input.suppliedTargetDeviceId;
    }
    if (input.existingRouteDeviceIds.length === 1) {
        return input.existingRouteDeviceIds[0];
    }
    if (input.supportedTargetDeviceIds.length === 1) {
        return input.supportedTargetDeviceIds[0];
    }
    return undefined;
}

function materializeSidechainRouteIdentityArguments(
    command: ToolCallResult,
    context: ProjectContext
): Record<string, unknown> {
    const materializedArguments: Record<string, unknown> = Object.fromEntries(Object.entries(command.arguments));
    if (command.name === 'addSidechainRoute' || command.name === 'removeSidechainRoute') {
        const sourceTrackId = command.arguments.sourceTrackId;
        const suppliedTargetTrackId = command.arguments.targetTrackId;
        const suppliedTargetDeviceId = command.arguments.targetDeviceId;
        const targetTrackIdFromDevice = findSidechainDeviceTrackId(context, suppliedTargetDeviceId);
        const targetTrackId = targetTrackIdFromDevice ?? suppliedTargetTrackId;
        if (typeof targetTrackId === 'string') {
            materializedArguments.targetTrackId = targetTrackId;
            const existingRouteDeviceIds = readExistingSidechainTargetDeviceIds(context, sourceTrackId, targetTrackId);
            const supportedTargetDeviceIds = readSupportedSidechainTargetDeviceIds(context, targetTrackId);
            const targetDeviceId = readSidechainTargetDeviceId({
                suppliedTargetDeviceId,
                existingRouteDeviceIds,
                supportedTargetDeviceIds,
            });
            if (targetDeviceId !== undefined) {
                materializedArguments.targetDeviceId = targetDeviceId;
            }
        }
    }
    return materializedArguments;
}

function getTargetRuleValues(
    targetRule: ExecutableAppActionTargetRule,
    arguments_: Readonly<Record<string, unknown>>
): readonly string[] | null {
    const value = arguments_[targetRule.argument];
    if (value === undefined && targetRule.optional === true) {
        return [];
    }
    if (targetRule.cardinality === 'many') {
        return Array.isArray(value) && value.length > 0 && value.every(isSafeId) ? value : null;
    }
    return isSafeId(value) ? [value] : null;
}

/**
 * A batch-local target has no snapshot row yet, so its owning track is read from the plan: a
 * created track or bus owns itself, and a created clip is owned by whatever its producing
 * `addClip` targeted — which may itself still be a `$binding` literal.
 */
function resolveBatchLocalParentTrackId(
    capability: AppDerivedParentTrackTargetCapability,
    binding: string,
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>
): string | null {
    if (capability === 'track' || capability === 'routable-source' || capability === 'bus') {
        return `$${binding}`;
    }
    return producersByBinding.get(binding)?.parentTrackReference ?? null;
}

function resolveParentTrackId(
    capability: AppDerivedParentTrackTargetCapability,
    targetId: string,
    context: ProjectContext,
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>
): string | null {
    if (targetId.startsWith('$')) {
        return resolveBatchLocalParentTrackId(capability, targetId.slice(1), producersByBinding);
    }
    if (capability === 'track' || capability === 'routable-source' || capability === 'bus') {
        return targetId;
    }
    return findTargetOwnerTrackIds(capability, targetId, context)[0] ?? null;
}

function isParentTrackTargetCapability(
    capability: ExecutableAppActionTargetRule['capability'],
    allowedCapabilities: readonly AppDerivedParentTrackTargetCapability[]
): capability is AppDerivedParentTrackTargetCapability {
    return allowedCapabilities.some((allowedCapability) => allowedCapability === capability);
}

type AppDerivedMutationIdentityMaterializer = (input: {
    argumentRule: AppDerivedMutationIdentityArgument;
    arguments_: Readonly<Record<string, unknown>>;
    context: ProjectContext;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    targetRules: ExecutableAppActionGroundingRules['targetRules'];
}) => readonly string[] | null;

function materializeParentTrackIds({
    argumentRule,
    arguments_,
    context,
    producersByBinding,
    targetRules,
}: Parameters<AppDerivedMutationIdentityMaterializer>[0]): readonly string[] | null {
    const parentTrackIds = new Set<string>();
    let matchedTargetRule = false;
    for (const targetRule of targetRules) {
        if (!isParentTrackTargetCapability(targetRule.capability, argumentRule.targetCapabilities)) {
            continue;
        }
        matchedTargetRule = true;
        const targetIds = getTargetRuleValues(targetRule, arguments_);
        if (targetIds === null) {
            return null;
        }
        for (const targetId of targetIds) {
            const parentTrackId = resolveParentTrackId(targetRule.capability, targetId, context, producersByBinding);
            if (parentTrackId === null) {
                return null;
            }
            parentTrackIds.add(parentTrackId);
        }
    }
    return matchedTargetRule && parentTrackIds.size > 0 ? [...parentTrackIds] : null;
}

const APP_DERIVED_MUTATION_IDENTITY_MATERIALIZERS = {
    parentTrackIds: materializeParentTrackIds,
} satisfies Record<AppDerivedMutationIdentityArgumentName, AppDerivedMutationIdentityMaterializer>;

function isAppDerivedMutationIdentityArgumentName(value: string): value is AppDerivedMutationIdentityArgumentName {
    return Object.hasOwn(APP_DERIVED_MUTATION_IDENTITY_MATERIALIZERS, value);
}

function materializeMutationIdentityArguments(input: {
    command: ToolCallResult;
    context: ProjectContext;
    mutationIdentityRules: readonly MutationIdentityRule[];
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    targetRules: ExecutableAppActionGroundingRules['targetRules'];
}): { status: 'accepted'; arguments: Readonly<Record<string, unknown>> } | RejectedCompilation {
    const materializedArguments = materializeSidechainRouteIdentityArguments(input.command, input.context);
    for (const identityRule of input.mutationIdentityRules) {
        const identityArguments = [...identityRule.arguments];
        if ('fallbackArguments' in identityRule && identityRule.fallbackArguments !== undefined) {
            identityArguments.push(...identityRule.fallbackArguments);
        }
        for (const argumentRule of identityArguments) {
            if (argumentRule.source !== 'app-derived') {
                continue;
            }
            const argumentName: string = argumentRule.argument;
            if (!isAppDerivedMutationIdentityArgumentName(argumentName)) {
                return {
                    status: 'rejected',
                    reason: `Structured command app-derived mutation identity is not registered: ${argumentName}`,
                };
            }
            const value = APP_DERIVED_MUTATION_IDENTITY_MATERIALIZERS[argumentName]({
                argumentRule,
                arguments_: materializedArguments,
                context: input.context,
                producersByBinding: input.producersByBinding,
                targetRules: input.targetRules,
            });
            if (value === null) {
                return {
                    status: 'rejected',
                    reason: `Structured command app-derived mutation identity could not be materialized: ${argumentName}`,
                };
            }
            materializedArguments[argumentName] = value;
        }
    }

    return { status: 'accepted', arguments: materializedArguments };
}

function getMutationIdentityLabel(
    mutationIdentityRules: readonly MutationIdentityRule[],
    arguments_: Readonly<Record<string, unknown>>
): string {
    const values: unknown[] = [];
    for (const rule of mutationIdentityRules) {
        if (rule.resourceReferenceOnly === true) {
            continue;
        }
        const expandedIdentityValues = getExpandedMutationIdentityValues(rule, arguments_);
        if (expandedIdentityValues !== null) {
            values.push(...expandedIdentityValues.flat());
        }
    }
    return values.length === 0 ? 'singleton resource' : values.join(',');
}

export function checkCommandWriteConflict(input: {
    command: ToolCallResult;
    context: ProjectContext;
    mutationIdempotent: boolean;
    mutationIdentityRules: readonly MutationIdentityRule[];
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    targetRules: ExecutableAppActionGroundingRules['targetRules'];
    mutationResourceWrites: Map<string, { destructive: boolean }>;
    targetCommandArguments: Map<string, string>;
    targetLabel?: string;
}): { status: 'accepted'; commandKey: string } | RejectedCompilation {
    const commandKey = getCanonicalCommandIdentity(input.command);
    const targetLabel =
        input.targetLabel ?? getMutationIdentityLabel(input.mutationIdentityRules, input.command.arguments);
    const materialization = materializeMutationIdentityArguments({
        command: input.command,
        context: input.context,
        mutationIdentityRules: input.mutationIdentityRules,
        producersByBinding: input.producersByBinding,
        targetRules: input.targetRules,
    });
    if (materialization.status === 'rejected') {
        return materialization;
    }
    const materializedArguments = materialization.arguments;
    const mutationWriteIdentities = getMutationWriteIdentities(
        input.command.name,
        input.mutationIdentityRules,
        materializedArguments
    );
    const mutationResourceWriteIdentities = getMutationResourceWriteIdentities(
        input.mutationIdentityRules,
        materializedArguments
    );
    if (mutationWriteIdentities === null || mutationResourceWriteIdentities === null) {
        return {
            status: 'rejected',
            reason: `Structured command mutation identity does not match the registered contract: ${input.command.name}`,
        };
    }
    if (
        mutationWriteIdentities.some((identity) => {
            const priorArguments = input.targetCommandArguments.get(identity);
            return priorArguments !== undefined && (!input.mutationIdempotent || priorArguments !== commandKey);
        })
    ) {
        return {
            status: 'rejected',
            reason: `Structured command writes for ${input.command.name} on ${targetLabel} are not safely composable.`,
        };
    }
    const destructive = /^remove|^delete/u.test(input.command.name);
    if (
        mutationResourceWriteIdentities.some((write) => {
            const priorWrite = input.mutationResourceWrites.get(write.identity);
            const currentDestructive = write.destructive ?? destructive;
            return priorWrite !== undefined && (currentDestructive || priorWrite.destructive);
        })
    ) {
        return {
            status: 'rejected',
            reason: 'Structured command list contains contradictory mutation resources.',
        };
    }
    for (const identity of mutationWriteIdentities) {
        input.targetCommandArguments.set(identity, commandKey);
    }
    for (const write of mutationResourceWriteIdentities) {
        input.mutationResourceWrites.set(write.identity, { destructive: write.destructive ?? destructive });
    }
    return { status: 'accepted', commandKey };
}

function getCanonicalCommandIdentity(command: ToolCallResult): string {
    return canonicalJson(command);
}
