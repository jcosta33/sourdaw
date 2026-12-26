import { getExecutableAppActionEffect, getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { type ProjectContext } from '../models/ProjectContext';
import { type ProposalProtectionFacts } from '../models/ProposalGroundingBasis';
import { type LlmActionRejection } from '../transformers/llmActionBridge';

import { proposalCommandShape } from './proposalShape/proposalCommandShape';
import { unionProposalProtectionFacts } from './proposalShape/proposalGroundingBasis';
import { proposalProtection } from './proposalShape/proposalProtection';

function rejection(index: number, name: string, reason: string): LlmActionRejection {
    return { index, name, reason };
}

function collectAllowedAuthorityIds(
    creativeAuthority: CreativeRequestAuthority,
    context: ProjectContext,
    batchLocalCreatedIds: readonly string[]
): Set<string> {
    const allowedIds = new Set<string>(batchLocalCreatedIds);
    const allowedTrackIds = new Set<string>();
    for (const target of creativeAuthority.targets) {
        for (const id of target.objectIds) {
            allowedIds.add(id);
            if (target.objectType === 'track') {
                allowedTrackIds.add(id);
            }
        }
        if (target.parentTrackId !== null) {
            allowedIds.add(target.parentTrackId);
        }
    }
    for (const track of context.tracks) {
        if (!allowedTrackIds.has(track.id)) {
            continue;
        }
        for (const clip of track.clips) {
            allowedIds.add(clip.id);
        }
        for (const device of track.devices) {
            allowedIds.add(device.id);
        }
    }
    for (const lane of context.automationLanes ?? []) {
        if (allowedTrackIds.has(lane.trackId)) {
            allowedIds.add(lane.id);
        }
    }
    return allowedIds;
}

function collectDeviceParameterArgumentValues(
    actionType: string,
    payload: Readonly<Record<string, unknown>>
): Set<string> {
    const paramIds = new Set<string>();
    const rules = getExecutableAppActionGroundingRules(actionType);
    for (const rule of rules?.targetRules ?? []) {
        if (rule.capability === 'device-parameter') {
            const value = payload[rule.argument];
            if (typeof value === 'string') {
                paramIds.add(value);
            }
        }
    }
    return paramIds;
}

function isTargetIdAllowed(touchedId: string, allowedIds: ReadonlySet<string>): boolean {
    if (allowedIds.has(touchedId)) {
        return true;
    }
    const separatorIndex = touchedId.indexOf(':');
    return separatorIndex > 0 && allowedIds.has(touchedId.slice(0, separatorIndex));
}

function findDisallowedAuthorityTarget(
    actions: readonly { type: string; payload?: unknown }[],
    creativeAuthority: CreativeRequestAuthority,
    context: ProjectContext,
    batchLocalCreatedIds: readonly string[]
): LlmActionRejection | null {
    if (creativeAuthority.mode !== 'edit' || creativeAuthority.targets.length === 0) {
        return null;
    }
    const allowedIds = collectAllowedAuthorityIds(creativeAuthority, context, batchLocalCreatedIds);
    for (const [index, action] of actions.entries()) {
        const payload = isRecord(action.payload) ? action.payload : {};
        const paramIds = collectDeviceParameterArgumentValues(action.type, payload);
        for (const touchedId of proposalCommandShape.touchedObjectIds(action.type, payload, context)) {
            if (!paramIds.has(touchedId) && !isTargetIdAllowed(touchedId, allowedIds)) {
                return rejection(index, action.type, `Creative authority does not cover target ${touchedId}`);
            }
        }
    }
    return null;
}

type EffectCondition = NonNullable<
    NonNullable<ReturnType<typeof getExecutableAppActionEffect>>['conditional']
>[number]['when'];

function collectPayloadClipIds(payload: Readonly<Record<string, unknown>>): string[] {
    const ids: string[] = [];
    if (typeof payload.clipId === 'string') {
        ids.push(payload.clipId);
    }
    if (Array.isArray(payload.clipIds)) {
        for (const id of payload.clipIds) {
            if (typeof id === 'string') {
                ids.push(id);
            }
        }
    }
    if (Array.isArray(payload.placements)) {
        for (const item of payload.placements) {
            if (isRecord(item) && typeof item.clipId === 'string') {
                ids.push(item.clipId);
            }
        }
    }
    return ids;
}

function targetsMidiClip(payload: Readonly<Record<string, unknown>>, context: ProjectContext): boolean {
    const clipIds = collectPayloadClipIds(payload);
    if (clipIds.length === 0) {
        return true;
    }
    const clipsById = new Map(context.tracks.flatMap((track) => track.clips.map((clip) => [clip.id, clip] as const)));
    return clipIds.some((clipId) => {
        const clip = clipsById.get(clipId);
        return clip === undefined || clip.type === 'midi';
    });
}

function isMidiTrackTarget(payload: Readonly<Record<string, unknown>>, context: ProjectContext): boolean {
    if (typeof payload.kind === 'string') {
        return payload.kind === 'midi';
    }
    if (typeof payload.trackId !== 'string') {
        return true;
    }
    const track = context.tracks.find((candidate) => candidate.id === payload.trackId);
    return track === undefined || track.kind === 'midi';
}

function isFolderTrackTarget(payload: Readonly<Record<string, unknown>>, context: ProjectContext): boolean {
    let track: ProjectContext['tracks'][number] | undefined;
    if (typeof payload.trackId === 'string') {
        track = context.tracks.find((candidate) => candidate.id === payload.trackId);
    } else if (typeof payload.deviceId === 'string') {
        track = context.tracks.find((candidate) => candidate.devices.some((device) => device.id === payload.deviceId));
    }
    return track === undefined || track.kind === 'folder';
}

const CONDITIONAL_EFFECT_EVALUATORS: Readonly<
    Record<EffectCondition, (payload: Readonly<Record<string, unknown>>, context: ProjectContext) => boolean>
> = {
    'midi-clip': targetsMidiClip,
    'midi-track-kind': isMidiTrackTarget,
    'transport-playing-in-recording-mode': (_payload, context) => context.isPlaying && context.isRecording,
    'recording-in-progress': (_payload, context) => context.isRecording,
    'folder-strip-activation': isFolderTrackTarget,
    'repitch-stretch-mode': () => true,
};

function isConditionalEffectActive(
    condition: EffectCondition,
    payload: Readonly<Record<string, unknown>>,
    context: ProjectContext
): boolean {
    return CONDITIONAL_EFFECT_EVALUATORS[condition](payload, context);
}

function findActionExcludedDimension(
    action: { type: string; payload?: unknown },
    excluded: ReadonlySet<string>,
    context: ProjectContext
): string | undefined {
    const effect = getExecutableAppActionEffect(action.type);
    if (effect === null) {
        return undefined;
    }
    const direct = effect.dimensions.find((dimension) => excluded.has(dimension));
    if (direct !== undefined) {
        return direct;
    }
    const payload = isRecord(action.payload) ? action.payload : {};
    const conditional = effect.conditional?.find(
        (entry) => excluded.has(entry.dimension) && isConditionalEffectActive(entry.when, payload, context)
    );
    return conditional?.dimension;
}

function findExcludedDimensionRejection(
    actions: readonly { type: string; payload?: unknown }[],
    creativeAuthority: CreativeRequestAuthority,
    context: ProjectContext
): LlmActionRejection | null {
    const excluded: ReadonlySet<string> = new Set(
        creativeAuthority.prohibitions
            .filter((prohibition) => prohibition.kind === 'exclude-dimension')
            .map((prohibition) => prohibition.dimension)
    );
    if (excluded.size === 0) {
        return null;
    }
    for (const [index, action] of actions.entries()) {
        const violated = findActionExcludedDimension(action, excluded, context);
        if (violated !== undefined) {
            return rejection(index, action.type, `Creative authority excludes the ${violated} edit dimension`);
        }
    }
    return null;
}

function findProtectionFactsRejection(input: {
    actions: readonly { type: string; payload?: unknown }[];
    context: ProjectContext;
    creativeAuthority: CreativeRequestAuthority | undefined;
    protectionFacts: ProposalProtectionFacts | undefined;
}): LlmActionRejection | null {
    const authorityProtected = (input.creativeAuthority?.prohibitions ?? [])
        .filter((prohibition) => prohibition.kind === 'protect-object')
        .map((prohibition) => ({ id: prohibition.objectId, name: prohibition.objectId }));
    if (input.protectionFacts === undefined && authorityProtected.length === 0) {
        return null;
    }
    const combinedFacts = unionProposalProtectionFacts(
        input.protectionFacts ?? { protectedUnchanged: [], protectedControls: [] },
        { protectedUnchanged: authorityProtected, protectedControls: [] }
    );
    const changed = proposalProtection.findChange(input.actions, combinedFacts, input.context);
    if (changed !== null) {
        return rejection(
            0,
            '<batch>',
            `Proposal changes protected "${changed.name}" (${changed.id}), which must remain unchanged`
        );
    }
    return null;
}

/**
 * Enforces `creativeAuthority` (`read-only`, `edit` target scope, `exclude-dimension` and
 * `protect-object` prohibitions) and structured `protectionFacts` on a bridged or expanded batch.
 */
export function validateBridgedAuthorityAndProtections(input: {
    actions: readonly { type: string; payload?: unknown }[];
    context: ProjectContext;
    creativeAuthority: CreativeRequestAuthority | undefined;
    protectionFacts: ProposalProtectionFacts | undefined;
    batchLocalCreatedIds: readonly string[];
}): LlmActionRejection | null {
    const { actions, context, creativeAuthority, protectionFacts, batchLocalCreatedIds } = input;
    if (creativeAuthority?.mode === 'read-only' && actions.length > 0) {
        return rejection(
            0,
            actions[0]?.type ?? '<batch>',
            'Creative authority is read-only and admits no writing command'
        );
    }
    if (creativeAuthority !== undefined) {
        const targetRejection = findDisallowedAuthorityTarget(
            actions,
            creativeAuthority,
            context,
            batchLocalCreatedIds
        );
        if (targetRejection !== null) {
            return targetRejection;
        }
        const dimensionRejection = findExcludedDimensionRejection(actions, creativeAuthority, context);
        if (dimensionRejection !== null) {
            return dimensionRejection;
        }
    }
    return findProtectionFactsRejection({ actions, context, creativeAuthority, protectionFacts });
}
