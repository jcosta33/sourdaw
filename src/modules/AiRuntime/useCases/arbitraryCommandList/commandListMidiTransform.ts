import {
    expandMidiTransform,
    getExecutableAppActionGroundingRules,
    getMidiTransformContract,
} from '#/modules/Command/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { type ProjectContext } from '../../models/ProjectContext';
import { type SemanticCommandListItem } from '../../models/SemanticCommandList';
import { type ToolCallResult } from '../../transformers/toolCallParser';

import { BATCH_LOCAL_BINDING_PATTERN } from '../agentReference/batchLocalBindingProducers';
import { isAgentReferenceCapabilityCandidate } from '../agentReference/isAgentReferenceCapabilityCandidate';

import {
    type CompiledItemEvidence,
    type DeclaredBatchLocalProducer,
    type RejectedCompilation,
} from './arbitraryCommandListTypes';
import { checkCommandWriteConflict } from './commandListWriteConflict';

const MAX_QUOTED_REFERENCE_LENGTH = 64;

function isSafeId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function dependsTransitivelyOn(
    item: SemanticCommandListItem,
    dependencyId: string,
    itemsById: ReadonlyMap<string, SemanticCommandListItem>
): boolean {
    const visited = new Set<string>();
    const pending: string[] = [];
    if (item.dependsOn !== undefined) {
        pending.push(...item.dependsOn);
    }
    while (pending.length > 0) {
        const candidateId = pending.pop();
        if (candidateId === undefined || visited.has(candidateId)) {
            continue;
        }
        if (candidateId === dependencyId) {
            return true;
        }
        visited.add(candidateId);
        const dependencyIds = itemsById.get(candidateId)?.dependsOn;
        if (dependencyIds !== undefined) {
            pending.push(...dependencyIds);
        }
    }
    return false;
}

/** The only command a transform ever compiles to. Nothing new executes because of a transform. */
const EXPANDED_TRANSFORM_COMMAND_NAME = 'addNotes';

/** A transform writes notes, so its clip must be one the batch is allowed to write notes into. */
const MIDI_TRANSFORM_TARGET_CAPABILITY = 'writable-midi-clip';

/**
 * A clip reference is provider-authored text that only has to be a bounded id, so it is named back
 * in a rejection the chat renders only while it is short enough to read as a reference.
 */
function describeTargetReference(value: string): string {
    return value.length <= MAX_QUOTED_REFERENCE_LENGTH ? `target ${value}` : 'target too long to name';
}

type TransformClipResolution = { status: 'accepted'; clipSpanBeats: number } | RejectedCompilation;

/**
 * A transform writes into exactly one clip, so its span is what bounds every note it produces. A
 * clip this batch creates has no snapshot row yet and reports the span its own item declared; an
 * existing clip reports the span the project holds. The clip's sounding window is narrower than that
 * when the clip is slipped or looped, and the bridge still checks it note by note — this is the outer
 * bound, not a substitute for that check.
 */
function resolveTransformClipSpanBeats(input: {
    clipReference: unknown;
    context: ProjectContext;
    item: SemanticCommandListItem;
    itemsById: ReadonlyMap<string, SemanticCommandListItem>;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
}): TransformClipResolution {
    const { clipReference } = input;
    if (!isSafeId(clipReference)) {
        return { status: 'rejected', reason: `MIDI transform ${input.item.name} names no bounded target clip.` };
    }
    if (!clipReference.startsWith('$')) {
        const clip = input.context.tracks
            .flatMap((track) => track.clips)
            .find((candidate) => candidate.id === clipReference);
        if (
            clip === undefined ||
            !isAgentReferenceCapabilityCandidate({
                capability: MIDI_TRANSFORM_TARGET_CAPABILITY,
                context: input.context,
                id: clipReference,
            })
        ) {
            return {
                status: 'rejected',
                reason: `MIDI transform ${describeTargetReference(clipReference)} is outside the writable MIDI clip contract.`,
            };
        }
        const clipSpanBeats = clip.endBeat - clip.startBeat;
        if (clipSpanBeats <= 0) {
            return {
                status: 'rejected',
                reason: `MIDI transform ${describeTargetReference(clipReference)} spans no beats.`,
            };
        }
        return { status: 'accepted', clipSpanBeats };
    }
    const binding = clipReference.slice(1);
    const producer = input.producersByBinding.get(binding);
    if (
        !BATCH_LOCAL_BINDING_PATTERN.test(binding) ||
        producer === undefined ||
        !producer.capabilities.includes(MIDI_TRANSFORM_TARGET_CAPABILITY) ||
        !dependsTransitivelyOn(input.item, producer.itemId, input.itemsById)
    ) {
        return {
            status: 'rejected',
            reason: `MIDI transform ${input.item.name} requires an earlier bounded producer for ${describeTargetReference(clipReference)}.`,
        };
    }
    const clipSpanBeats = producer.createdClipSpanBeats;
    if (clipSpanBeats === undefined) {
        return {
            status: 'rejected',
            reason: `MIDI transform ${input.item.name} has no declared clip span for ${describeTargetReference(clipReference)} to fit inside.`,
        };
    }
    return { status: 'accepted', clipSpanBeats };
}

type TransformCompilation =
    { status: 'accepted'; commands: ToolCallResult[]; itemEvidence: CompiledItemEvidence } | RejectedCompilation;

/**
 * Turns one transform item into the `addNotes` commands that carry its notes. The expansion is one
 * application-authored write to one clip, so it registers a single write identity however many
 * commands the note count costs — a second item writing the same clip still collides with it.
 */
export type CompileMidiTransformItemInput = {
    commandStart: number;
    context: ProjectContext;
    dependsOn: string[];
    item: SemanticCommandListItem;
    itemsById: ReadonlyMap<string, SemanticCommandListItem>;
    mutationResourceWrites: Map<string, { destructive: boolean }>;
    producersByBinding: ReadonlyMap<string, DeclaredBatchLocalProducer>;
    targetCommandArguments: Map<string, string>;
};

export function compileMidiTransformItem(input: CompileMidiTransformItemInput): TransformCompilation {
    const { item } = input;
    if (item.selector !== undefined || (item.repeat?.count ?? 1) !== 1) {
        return {
            status: 'rejected',
            reason: `MIDI transform ${item.name} is not one bounded item without a selector.`,
        };
    }
    const clipResolution = resolveTransformClipSpanBeats({
        clipReference: item.arguments[getMidiTransformContract().clipArgument],
        context: input.context,
        item,
        itemsById: input.itemsById,
        producersByBinding: input.producersByBinding,
    });
    if (clipResolution.status === 'rejected') {
        return clipResolution;
    }
    const expansion = expandMidiTransform({
        arguments: item.arguments,
        clipSpanBeats: clipResolution.clipSpanBeats,
        name: item.name,
    });
    if ('rejectionReason' in expansion) {
        return { status: 'rejected', reason: expansion.rejectionReason };
    }
    const rules = getExecutableAppActionGroundingRules(EXPANDED_TRANSFORM_COMMAND_NAME);
    if (rules === null) {
        return {
            status: 'rejected',
            reason: `Structured command ${EXPANDED_TRANSFORM_COMMAND_NAME} is not an executable catalog command.`,
        };
    }
    const commands: ToolCallResult[] = expansion.commands.map((commandArguments) => ({
        name: EXPANDED_TRANSFORM_COMMAND_NAME,
        arguments: { clipId: commandArguments.clipId, notes: structuredClone(commandArguments.notes) },
    }));
    const [firstCommand] = commands;
    if (firstCommand === undefined) {
        return {
            status: 'rejected',
            reason: `MIDI transform ${item.name} produced no commands.`,
        };
    }
    const writeCheck = checkCommandWriteConflict({
        command: firstCommand,
        context: input.context,
        mutationIdempotent: rules.mutationIdempotent,
        mutationIdentityRules: rules.mutationIdentityRules,
        producersByBinding: input.producersByBinding,
        targetRules: rules.targetRules,
        mutationResourceWrites: input.mutationResourceWrites,
        targetCommandArguments: input.targetCommandArguments,
    });
    if (writeCheck.status === 'rejected') {
        return writeCheck;
    }
    return {
        status: 'accepted',
        commands,
        itemEvidence: {
            canonicalStableIds: [],
            declaredCommandIdentities: commands.map(getCanonicalCommandIdentity),
            itemId: item.id,
            commandName: EXPANDED_TRANSFORM_COMMAND_NAME,
            dependsOn: input.dependsOn,
            declaredCommandCount: commands.length,
            omittedCommandCount: 0,
            representativeCommandIndexes: commands.map((_command, offset) => input.commandStart + offset),
            stableIds: [],
            commandStart: input.commandStart,
            commandCount: commands.length,
        },
    };
}

function getCanonicalCommandIdentity(command: ToolCallResult): string {
    return canonicalJson(command);
}
