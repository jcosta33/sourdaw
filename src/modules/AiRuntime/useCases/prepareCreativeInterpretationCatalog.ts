import { type getExecutableAppActionEffect } from '#/modules/Command/useCases';
import { digest } from '#/utils/canonicalDigest';

import {
    CREATIVE_EDIT_DIMENSIONS,
    type CreativeConstraintCandidate,
    type CreativeEditDimension,
    type CreativeCreationSlot,
    type CreativeEditDimensionCandidate,
    type CreativeInterpretationCatalog,
    type CreativeRequestMode,
    type CreativeTargetCandidate,
    getCreativeSelectionSnapshot,
} from '../models/CreativeInterpretation';
import { type ProjectContext, type ProjectContextClip } from '../models/ProjectContext';
import { normalizePromptText } from '../transformers/normalizePromptText';

import { findPlannableTrackExclusion } from './findPlannableTrackExclusion';
import { readBriefProtectedTrackIds, readBriefScopedProtectedTrackIds } from './readBriefProtectedTrackIds';

const TRACK_CREATION_BUDGET = 4;
const CLIP_CREATION_BUDGET = 8;
const NOTE_CREATION_BUDGET = 256;
const DEVICE_CREATION_BUDGET = 4;

type CommandEffectDimension = NonNullable<ReturnType<typeof getExecutableAppActionEffect>>['dimensions'][number];

const PUBLISHED_EDIT_DIMENSIONS: readonly Extract<CommandEffectDimension, CreativeEditDimension>[] =
    CREATIVE_EDIT_DIMENSIONS;

type ClipWithTrack = { clip: ProjectContextClip; trackId: string };

function collectClips(context: ProjectContext): ClipWithTrack[] {
    return context.tracks.flatMap((track) => track.clips.map((clip) => ({ clip, trackId: track.id })));
}

function mentionsName(normalizedPrompt: string, name: string): boolean {
    const normalizedName = normalizePromptText(name);
    if (normalizedName.length === 0) {
        return false;
    }
    return ` ${normalizedPrompt} `.includes(` ${normalizedName} `);
}

function collectExplicitTargets(prompt: string, context: ProjectContext): CreativeTargetCandidate[] {
    const normalizedPrompt = normalizePromptText(prompt);
    const targets: CreativeTargetCandidate[] = [];
    for (const track of context.tracks) {
        if (mentionsName(normalizedPrompt, track.name)) {
            targets.push({
                candidateId: `target-${String(targets.length + 1)}`,
                provenance: 'explicit-reference',
                objectType: 'track',
                objectIds: [track.id],
                parentTrackId: null,
                label: track.name,
            });
        }
    }
    const sectionNames = new Set((context.sections ?? []).map((section) => normalizePromptText(section.name)));
    for (const { clip, trackId } of collectClips(context)) {
        const normalizedClipName = normalizePromptText(clip.name);
        if (sectionNames.has(normalizedClipName)) {
            continue;
        }
        if (mentionsName(normalizedPrompt, clip.name)) {
            targets.push({
                candidateId: `target-${String(targets.length + 1)}`,
                provenance: 'explicit-reference',
                objectType: 'clip',
                objectIds: [clip.id],
                parentTrackId: trackId,
                label: clip.name,
            });
        }
    }
    return targets;
}

function collectAgentDecidedTargets(
    context: ProjectContext,
    protectedIds: ReadonlySet<string>
): CreativeTargetCandidate[] {
    const excluded = new Set([...protectedIds, ...readBriefProtectedTrackIds(context)]);
    return context.tracks
        .filter((track) => findPlannableTrackExclusion(track, excluded) === null)
        .map((track, index) => ({
            candidateId: `target-${String(index + 1)}`,
            provenance: 'agent-decided' as const,
            objectType: 'track' as const,
            objectIds: [track.id],
            parentTrackId: null,
            label: track.name,
        }));
}

function collectContextualTargets(
    context: ProjectContext,
    protectedIds: ReadonlySet<string>
): CreativeTargetCandidate[] {
    const targets: CreativeTargetCandidate[] = [];
    const nextId = () => `target-${String(targets.length + 1)}`;
    const selectedTrack = context.tracks.find((track) => track.id === context.selectedTrackId) ?? null;
    if (selectedTrack !== null) {
        targets.push({
            candidateId: nextId(),
            provenance: 'contextual-selection',
            objectType: 'track',
            objectIds: [selectedTrack.id],
            parentTrackId: null,
            label: selectedTrack.name,
        });
    }
    if (context.selectedClipIds.length > 1) {
        targets.push({
            candidateId: nextId(),
            provenance: 'contextual-selection',
            objectType: 'clip-set',
            objectIds: [...context.selectedClipIds],
            parentTrackId: null,
            label: `${String(context.selectedClipIds.length)} selected clips`,
        });
        return targets;
    }
    const selectedClip =
        context.selectedClipId === null
            ? undefined
            : collectClips(context).find(({ clip }) => clip.id === context.selectedClipId);
    if (
        selectedClip === undefined ||
        protectedIds.has(selectedClip.clip.id) ||
        protectedIds.has(selectedClip.trackId)
    ) {
        return targets;
    }
    targets.push({
        candidateId: nextId(),
        provenance: 'contextual-selection',
        objectType: 'clip',
        objectIds: [selectedClip.clip.id],
        parentTrackId: selectedClip.trackId,
        label: selectedClip.clip.name,
    });
    if (!targets.some((target) => target.objectType === 'track' && target.objectIds[0] === selectedClip.trackId)) {
        const parentTrack = context.tracks.find((track) => track.id === selectedClip.trackId);
        targets.push({
            candidateId: nextId(),
            provenance: 'contextual-selection',
            objectType: 'track',
            objectIds: [selectedClip.trackId],
            parentTrackId: null,
            label: parentTrack?.name ?? selectedClip.trackId,
        });
    }
    return targets;
}

function collectRequestTargets(
    prompt: string,
    context: ProjectContext,
    protectedIds: ReadonlySet<string>
): CreativeTargetCandidate[] {
    const explicitTargets = collectExplicitTargets(prompt, context);
    if (explicitTargets.length > 0) {
        return explicitTargets;
    }
    const contextualTargets = collectContextualTargets(context, protectedIds);
    if (contextualTargets.length > 0) {
        return contextualTargets;
    }
    return collectAgentDecidedTargets(context, protectedIds);
}

function resolveLockedObjectLabel(objectId: string, context: ProjectContext): string {
    const track = context.tracks.find((candidate) => candidate.id === objectId);
    if (track !== undefined) {
        return track.name;
    }
    for (const candidateTrack of context.tracks) {
        const clip = candidateTrack.clips.find((candidate) => candidate.id === objectId);
        if (clip !== undefined) {
            return clip.name;
        }
        const device = candidateTrack.devices.find((candidate) => candidate.id === objectId);
        if (device !== undefined) {
            return device.name ?? device.type;
        }
    }
    return objectId;
}

function collectConstraints(context: ProjectContext): CreativeConstraintCandidate[] {
    const constraints: CreativeConstraintCandidate[] = PUBLISHED_EDIT_DIMENSIONS.map((dimension, index) => ({
        candidateId: `constraint-${String(index + 1)}`,
        kind: 'exclude-dimension' as const,
        dimension,
    }));
    const seenProtectedIds = new Set<string>();
    for (const lock of context.productionBrief?.locks ?? []) {
        let lockedObjectId: string | null = null;
        if (lock.scope.kind === 'track') {
            lockedObjectId = lock.scope.trackId;
        } else if (lock.scope.kind === 'object') {
            lockedObjectId = lock.scope.objectId;
        }
        if (lockedObjectId === null || seenProtectedIds.has(lockedObjectId)) {
            continue;
        }
        seenProtectedIds.add(lockedObjectId);
        constraints.push({
            candidateId: `constraint-${String(constraints.length + 1)}`,
            kind: 'protect-object',
            objectId: lockedObjectId,
            label: resolveLockedObjectLabel(lockedObjectId, context),
        });
    }
    return constraints;
}

function withoutProtectedTargets(
    targets: readonly CreativeTargetCandidate[],
    protectedIds: ReadonlySet<string>,
    context: ProjectContext
): CreativeTargetCandidate[] {
    const clipTracks = new Map(collectClips(context).map(({ clip, trackId }) => [clip.id, trackId]));
    return targets.filter((target) =>
        target.objectIds.every((id) => !protectedIds.has(id) && !protectedIds.has(clipTracks.get(id) ?? ''))
    );
}

function collectCreationSlots(
    targets: readonly CreativeTargetCandidate[],
    context: ProjectContext
): CreativeCreationSlot[] {
    const trackCreationSlotId = 'slot-1';
    const slots: CreativeCreationSlot[] = [
        {
            candidateId: trackCreationSlotId,
            objectType: 'track',
            parentCandidateId: null,
            budget: TRACK_CREATION_BUDGET,
        },
    ];
    const trackKindById = new Map(context.tracks.map((track) => [track.id, track.kind]));
    const nextId = () => `slot-${String(slots.length + 1)}`;
    for (const trackCandidate of targets.filter(
        (target) => target.objectType === 'track' && target.provenance !== 'agent-decided'
    )) {
        const isMidiTrack = trackCandidate.objectIds.some((id) => trackKindById.get(id) === 'midi');
        if (isMidiTrack) {
            slots.push({
                candidateId: nextId(),
                objectType: 'clip',
                parentCandidateId: trackCandidate.candidateId,
                budget: CLIP_CREATION_BUDGET,
            });
            slots.push({
                candidateId: nextId(),
                objectType: 'notes',
                parentCandidateId: trackCandidate.candidateId,
                budget: NOTE_CREATION_BUDGET,
            });
        }
        slots.push({
            candidateId: nextId(),
            objectType: 'device',
            parentCandidateId: trackCandidate.candidateId,
            budget: DEVICE_CREATION_BUDGET,
        });
    }
    for (const clipCandidate of targets.filter((target) => target.objectType === 'clip')) {
        slots.push({
            candidateId: nextId(),
            objectType: 'notes',
            parentCandidateId: clipCandidate.candidateId,
            budget: NOTE_CREATION_BUDGET,
        });
    }
    slots.push({
        candidateId: nextId(),
        objectType: 'device',
        parentCandidateId: trackCreationSlotId,
        budget: DEVICE_CREATION_BUDGET,
    });
    slots.push({
        candidateId: nextId(),
        objectType: 'clip',
        parentCandidateId: trackCreationSlotId,
        budget: CLIP_CREATION_BUDGET,
    });
    return slots;
}

/**
 * Publishes structural targets, dimensions, locks, and creation slots for a project snapshot
 * without hand-rolled English prose parsing.
 */
export function prepareCreativeInterpretationCatalog(input: {
    prompt: string;
    context: ProjectContext;
    projectRevision: string;
    offersBrief?: boolean;
}): CreativeInterpretationCatalog {
    const { context, projectRevision } = input;
    const trimmedPrompt = input.prompt.trim();
    const requestDigest = digest(trimmedPrompt);
    const selection = getCreativeSelectionSnapshot(context);
    const catalogId = `creative-${digest({ requestDigest, revision: projectRevision, selection }).slice(0, 16)}`;

    const dimensions: CreativeEditDimensionCandidate[] = PUBLISHED_EDIT_DIMENSIONS.map((dimension) => ({
        candidateId: `dimension-${dimension}`,
        dimension,
    }));
    const constraints = collectConstraints(context);
    const protectedIds = readBriefScopedProtectedTrackIds(context);

    const candidates = collectRequestTargets(trimmedPrompt, context, protectedIds);
    const targets = withoutProtectedTargets(candidates, protectedIds, context);
    const creationSlots = collectCreationSlots(targets, context);
    const modes: CreativeRequestMode[] = targets.length > 0 ? ['edit', 'create', 'read-only'] : ['create', 'read-only'];
    if (input.offersBrief === true) {
        modes.push('brief');
    }

    return {
        schemaVersion: 1,
        catalogId,
        revision: projectRevision,
        requestDigest,
        selection,
        unresolvedExplicitReferences: [],
        modes,
        targets,
        dimensions,
        constraints,
        creationSlots,
    };
}
