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
import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES, type SemanticCommandListRoleFamily } from '../models/SemanticCommandList';
import { findIntroducedObjectRanges } from '../transformers/promptParser/hasHighLevelCreationEvidence';
import {
    maskQuotedTextContents,
    readQuotedTexts,
    scanPromptQuotedText,
} from '../transformers/promptParser/promptQuotedText';

import { CREATED_OBJECT_NOUN } from './agentReference/batchLocalBindingProducers';
import { findNamedRoleFamilies } from './agentReference/findNamedRoleFamilies';
import { getBestAgentReferenceNameRanges } from './agentReference/getBestAgentReferenceNameRanges';
import { getExplicitClipProtection } from './agentReference/getExplicitlyProtectedClips';
import { hasExplicitTrackSelection } from './agentReference/hasExplicitTrackSelection';
import { namesWholeProject } from './agentReference/namesWholeProject';
import { normalizeAgentReferenceText } from './agentReference/normalizeAgentReferenceText';
import { readExplicitProtections } from './agentReference/readExplicitProtections';
import { protectionSlots, type Range, type Slot } from './agentReference/readProtectionSlots';
import { resolveWorkflowTrackIds } from './agentReference/resolveWorkflowTrackIds';
import { findPlannableTrackExclusion } from './findPlannableTrackExclusion';
import { maskTrackReferences } from './maskTrackReferences';
import { readBriefProtectedTrackIds } from './readBriefProtectedTrackIds';

/**
 * Provisional ceilings on what one admitted creation slot may produce. They sit below the
 * MAX_LLM_ACTIONS_PER_BATCH-derived command budgets that actually bound a batch, and they are
 * interpretation bounds rather than musical limits: nothing here says a part may not be longer.
 */
const TRACK_CREATION_BUDGET = 4;
const CLIP_CREATION_BUDGET = 8;
const NOTE_CREATION_BUDGET = 256;
const DEVICE_CREATION_BUDGET = 4;

/**
 * Command keeps its effect vocabulary private to the module, so the binding is read off the callable
 * contract the barrel does publish rather than off a type export.
 */
type CommandEffectDimension = NonNullable<ReturnType<typeof getExecutableAppActionEffect>>['dimensions'][number];

/**
 * The published dimensions, retyped through the Command module's own effect vocabulary. Renaming or
 * dropping an effect dimension there stops this file compiling, which is the point: the catalog must
 * never offer a dimension no handler claims to mutate.
 */
const PUBLISHED_EDIT_DIMENSIONS: readonly Extract<CommandEffectDimension, CreativeEditDimension>[] =
    CREATIVE_EDIT_DIMENSIONS;

type ClipWithTrack = { clip: ProjectContextClip; trackId: string };

function collectClips(context: ProjectContext): ClipWithTrack[] {
    return context.tracks.flatMap((track) => track.clips.map((clip) => ({ clip, trackId: track.id })));
}

function maskRanges(text: string, ranges: readonly Range[]): string {
    return ranges.reduce(
        (masked, { start, end }) => `${masked.slice(0, start)}${' '.repeat(end - start)}${masked.slice(end)}`,
        text
    );
}

/**
 * `masked` with a letter wherever masking removed a word of `original`, so "the Reverb mix" never
 * reads as "the mix". Both texts share their offsets.
 */
function markMaskedWords(original: string, masked: string): string {
    return masked
        .split('')
        .map((unit, index) => (unit === ' ' && original[index] !== ' ' ? 'ǂ' : unit))
        .join('');
}

function hasAmbiguousProtectedName(text: string, objects: readonly { id: string; name: string }[]): boolean {
    const ranges = getBestAgentReferenceNameRanges(text, objects, 'exact');
    return ranges.some((range) =>
        ranges.some((other) => other.id !== range.id && other.start === range.start && other.end === range.end)
    );
}

function slotRange(slot: Slot): Range {
    return slot.completeRange ?? { start: slot.start, end: slot.end };
}

/** A family counts as protected only when it has tracks and the protections keep every one of them. */
function namesUnprotectedRoleFamily(
    text: string,
    context: ProjectContext,
    protectedTrackIds: readonly string[]
): boolean {
    const { named, modifying } = findNamedRoleFamilies(text, SEMANTIC_COMMAND_LIST_ROLE_FAMILIES);
    return [...named, ...modifying].some((family) => {
        const trackIds = resolveRoleFamilyTrackIds(context, family);
        return trackIds.length === 0 || trackIds.some((id) => !protectedTrackIds.includes(id));
    });
}

/** Positive name lookup loses only consumed, resolved clauses and the names of tracks protected whole. */
function readMutationProtections(prompt: string, context: ProjectContext) {
    const reading = readExplicitProtections(prompt, context);
    const unique = readExplicitProtections(prompt, context, { requireUniqueTrackOwners: true });
    const unresolved = [...reading.unresolved];
    for (const range of reading.resolvedTrackClauses) {
        if (
            !unique.resolvedTrackClauses.some(
                (resolved) => resolved.start === range.start && resolved.end === range.end
            )
        ) {
            unresolved.push(prompt.slice(range.start, range.end));
        }
    }
    const trackMasked = maskRanges(prompt, unique.resolvedTrackClauses);
    let clips = getExplicitClipProtection(prompt, context);
    if (!clips.complete) {
        clips = getExplicitClipProtection(trackMasked, context);
    }
    const clipRanges: Range[] = [];
    const protectedTracks = context.tracks.filter((track) => reading.protectedTrackIds.includes(track.id));
    const slots = protectionSlots.read(scanPromptQuotedText(prompt).maskedText);
    for (const slot of slots) {
        const range = slot.completeRange;
        if (range === null || !slot.strict) {
            continue;
        }
        const clause = prompt.slice(range.start, range.end);
        const clipClause = getExplicitClipProtection(clause, context);
        if (clipClause.complete && clipClause.clips.length > 0) {
            if (hasAmbiguousProtectedName(clause, [...protectedTracks, ...clipClause.clips])) {
                unresolved.push(clause);
            } else {
                clipRanges.push(range);
            }
        }
    }
    const unnamed = maskTrackReferences(prompt, context, ' ');
    const slotRanges = slots.map(slotRange);
    const blankedNames = reading.protectedNameRanges.filter(
        (name) =>
            !slotRanges.some(
                ({ start, end }) =>
                    start <= name.start &&
                    name.end <= end &&
                    namesUnprotectedRoleFamily(unnamed.slice(start, end), context, reading.protectedTrackIds)
            )
    );
    return {
        // Words after a protected name can leave its clause unconsumed, so the name is blanked on its own. It stays
        // readable where that clause also names an unprotected role family: the protected name then outranks the
        // family, rather than leaving the request to the selection or to every track.
        positivePrompt: maskRanges(trackMasked, [...clipRanges, ...blankedNames]),
        objectIds: [...new Set([...reading.protectedTrackIds, ...clips.clips.map((clip) => clip.id)])],
        unresolved,
        unreadHeldClauses: reading.unreadHeldClauses,
    };
}

/** Whole-word containment over the same folded vocabulary the reference grounder uses. */
function mentionsName(normalizedPrompt: string, name: string): boolean {
    const normalizedName = normalizeAgentReferenceText(name);
    if (normalizedName.length === 0) {
        return false;
    }
    return ` ${normalizedPrompt} `.includes(` ${normalizedName} `);
}

function collectExplicitTargets(prompt: string, context: ProjectContext): CreativeTargetCandidate[] {
    const normalizedPrompt = normalizeAgentReferenceText(prompt);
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
    for (const { clip, trackId } of collectClips(context)) {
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

type RoleFamilyReading = {
    /** Families the request asks to change ("tighten up the drums"). */
    named: SemanticCommandListRoleFamily[];
    /**
     * The request points at its object without naming a family to edit: the selection ("this bass
     * track"), an object it creates ("add a delay bus") or a noun a family word only modifies ("add a
     * drum machine"). Either way the agent decides no target.
     */
    pointsAtObject: boolean;
    /** The request opens by saying how the whole mix, song or project changes ("make the mix warmer"). */
    namesWholeProject: boolean;
};

/**
 * The role families the request's own words name, with quotations and track names blanked so a
 * quoted "bass" or the track "Drum Bus" names no family. Protection clauses are blanked too, so a
 * family one keeps ("leave the drums alone") names no target; the shared protection reader protects
 * that family's tracks. A family inside an object the request creates ("add a new bass track") names
 * that new object rather than the family's tracks. A request pointing at the selection ("this bass
 * track") names none.
 */
function readNamedRoleFamilies(positivePrompt: string, context: ProjectContext): RoleFamilyReading {
    if (hasExplicitTrackSelection(positivePrompt)) {
        return { named: [], pointsAtObject: true, namesWholeProject: false };
    }
    const slotRanges = protectionSlots.read(scanPromptQuotedText(positivePrompt).maskedText).map(slotRange);
    const unnamed = maskTrackReferences(positivePrompt, context, ' ');
    const createdObjects = findIntroducedObjectRanges(unnamed, CREATED_OBJECT_NOUN);
    const uncreated = maskRanges(unnamed, createdObjects);
    const outsideProtections = maskRanges(uncreated, slotRanges);
    const outside = findNamedRoleFamilies(outsideProtections, SEMANTIC_COMMAND_LIST_ROLE_FAMILIES);
    // A protection that binds something is already blank in `positivePrompt`. Any other wording shaped
    // like one ("except solo") stays visible, since it may narrow what the request changes.
    const marked = maskRanges(markMaskedWords(positivePrompt, unnamed), createdObjects);
    return {
        named: outside.named,
        pointsAtObject: createdObjects.length > 0 || outside.modifying.length > 0,
        namesWholeProject: namesWholeProject(marked),
    };
}

const SELECTION_POINTER =
    /\b(?:(?:selected|current|this|these) (?:(?:audio|midi|bus|folder) )?(?:tracks?|clips?|regions?|notes?|selection)|the selection)\b/u;

/** A request pointing at what is selected or current ("brighten the selected clip", "make this clip warmer"), whatever the object. */
function pointsAtSelection(positivePrompt: string): boolean {
    return SELECTION_POINTER.test(normalizeAgentReferenceText(maskQuotedTextContents(positivePrompt)));
}

function resolveRoleFamilyTrackIds(context: ProjectContext, family: SemanticCommandListRoleFamily): string[] {
    return resolveWorkflowTrackIds(context, `creative-role-${family}`, { all: [{ roleFamily: family }] });
}

/**
 * One target per track of each role family the request names ("tighten up the drums"), resolved by
 * the shared selector resolver the structured command list uses, so a family means the same tracks
 * here as in a `roleFamily` predicate. A track the brief protects is left out of its family, as a
 * whole-project vibe run leaves it out; a request naming that track still reaches it and meets the
 * brief's own refusal. Each track is its own candidate because a creation slot names
 * one parent object: a family candidate holding several tracks could carry a device to its first only.
 */
function collectRoleTargets(
    families: readonly SemanticCommandListRoleFamily[],
    context: ProjectContext
): CreativeTargetCandidate[] {
    const briefProtectedIds = readBriefProtectedTrackIds(context);
    const targets: CreativeTargetCandidate[] = [];
    for (const family of families) {
        for (const trackId of resolveRoleFamilyTrackIds(context, family).filter((id) => !briefProtectedIds.has(id))) {
            targets.push({
                candidateId: `target-${String(targets.length + 1)}`,
                provenance: 'role-reference',
                objectType: 'track',
                objectIds: [trackId],
                parentTrackId: null,
                label: context.tracks.find((track) => track.id === trackId)?.name ?? trackId,
            });
        }
    }
    return targets;
}

/**
 * Every track a whole-project vibe run could plan, offered when the request names no object, no role
 * family and nothing is selected ("polish the low end"). The catalog cannot tell a perceptual request
 * from any other, so it offers them for every such request, and admission keeps one only beside a
 * perceptual or comparative metric intent. The request's protections, a role family's tracks among
 * them, and the brief's are never offered.
 */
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

/**
 * The targets a request reaches, strongest reference first: named objects alone, else the tracks of
 * the role families it names, else, when it takes the one form that certainly asks to change the whole
 * project (`namesWholeProject`), names no family and points at neither the selection nor an object,
 * every plannable source. Otherwise the selection, else, when it names no family and points at no
 * object of its own, every plannable source again. A plannable source is one the request and the brief
 * do not protect.
 */
function collectRequestTargets(
    positivePrompt: string,
    context: ProjectContext,
    protectedIds: ReadonlySet<string>
): CreativeTargetCandidate[] {
    const explicitTargets = collectExplicitTargets(positivePrompt, context);
    if (explicitTargets.length > 0) {
        return explicitTargets;
    }
    const families = readNamedRoleFamilies(positivePrompt, context);
    const roleTargets = collectRoleTargets(families.named, context);
    if (roleTargets.length > 0) {
        return roleTargets;
    }
    const pointsElsewhere = families.pointsAtObject || pointsAtSelection(positivePrompt);
    if (families.namesWholeProject && families.named.length === 0 && !pointsElsewhere) {
        return collectAgentDecidedTargets(context, protectedIds);
    }
    const contextualTargets = collectContextualTargets(context, protectedIds);
    if (contextualTargets.length > 0 || families.named.length > 0 || pointsElsewhere) {
        return contextualTargets;
    }
    return collectAgentDecidedTargets(context, protectedIds);
}

/**
 * Selection only speaks when the request named nothing. A plural clip selection publishes one
 * `clip-set`, never a scalar clip derived from it, so an admitted authority can never narrow a
 * multi-clip request down to whichever clip happened to be focused last.
 */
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

function collectConstraints(
    context: ProjectContext,
    protectedObjectIds: readonly string[]
): CreativeConstraintCandidate[] {
    const constraints: CreativeConstraintCandidate[] = PUBLISHED_EDIT_DIMENSIONS.map((dimension, index) => ({
        candidateId: `constraint-${String(index + 1)}`,
        kind: 'exclude-dimension' as const,
        dimension,
    }));
    const objectsById = new Map<string, string>([
        ...context.tracks.map((track): [string, string] => [track.id, track.name]),
        ...collectClips(context).map(({ clip }): [string, string] => [clip.id, clip.name]),
    ]);
    for (const lock of context.productionBrief?.locks ?? []) {
        const objectId = lock.scope.kind === 'track' ? lock.scope.trackId : null;
        const lockedObjectId = lock.scope.kind === 'object' ? lock.scope.objectId : objectId;
        if (lockedObjectId === null) {
            continue;
        }
        constraints.push({
            candidateId: `constraint-${String(constraints.length + 1)}`,
            kind: 'protect-object',
            objectId: lockedObjectId,
            label: objectsById.get(lockedObjectId) ?? lockedObjectId,
        });
    }
    for (const objectId of protectedObjectIds) {
        if (
            constraints.some((constraint) => constraint.kind === 'protect-object' && constraint.objectId === objectId)
        ) {
            continue;
        }
        constraints.push({
            candidateId: `constraint-${String(constraints.length + 1)}`,
            kind: 'protect-object',
            objectId,
            label: objectsById.get(objectId) ?? objectId,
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

function collectCreationSlots(targets: readonly CreativeTargetCandidate[]): CreativeCreationSlot[] {
    const trackCreationSlotId = 'slot-1';
    const slots: CreativeCreationSlot[] = [
        {
            candidateId: trackCreationSlotId,
            objectType: 'track',
            parentCandidateId: null,
            budget: TRACK_CREATION_BUDGET,
        },
    ];
    const nextId = () => `slot-${String(slots.length + 1)}`;
    // Every target gets slots of its own: a slot names one parent object, so a request touching
    // several tracks (a comparison's subject beside its reference) needs one under each.
    // Pushed one at a time: `nextId` counts what the list already holds, so minting several ids in
    // one push call would hand every slot in it the same id and make all but the first unselectable.
    for (const trackCandidate of targets.filter((target) => target.objectType === 'track')) {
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
    // The contents a track this batch creates may carry. They hang under the track creation slot
    // rather than under a target, and come last so a slot looked up by object type still resolves to
    // the one covering an object the project already holds.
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
 * Publishes what a delegated request could legitimately mean against one project snapshot. It reads
 * project data and prompt text and decides nothing: every candidate carries an application-minted
 * opaque id, and only ids from this catalog can later be admitted.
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

    const protections = readMutationProtections(trimmedPrompt, context);
    const knownNames = new Set(
        [...context.tracks.map((track) => track.name), ...collectClips(context).map(({ clip }) => clip.name)].map(
            (name) => normalizeAgentReferenceText(name)
        )
    );
    const unresolvedExplicitReferences = [
        ...new Set([
            ...protections.unresolved,
            ...protections.unreadHeldClauses,
            ...readQuotedTexts(trimmedPrompt).filter((text) => !knownNames.has(normalizeAgentReferenceText(text))),
        ]),
    ];

    const dimensions: CreativeEditDimensionCandidate[] = PUBLISHED_EDIT_DIMENSIONS.map((dimension) => ({
        candidateId: `dimension-${dimension}`,
        dimension,
    }));
    const constraints = collectConstraints(context, protections.objectIds);
    const protectedIds = new Set(
        constraints.flatMap((constraint) => (constraint.kind === 'protect-object' ? [constraint.objectId] : []))
    );

    // An unresolved name or protection cannot fall back to selection and answer a different request.
    if (unresolvedExplicitReferences.length > 0) {
        return {
            schemaVersion: 1,
            catalogId,
            revision: projectRevision,
            requestDigest,
            selection,
            unresolvedExplicitReferences,
            modes: ['unresolved'],
            targets: [],
            dimensions,
            constraints,
            creationSlots: collectCreationSlots([]),
        };
    }

    const candidates = collectRequestTargets(protections.positivePrompt, context, protectedIds);
    const targets = withoutProtectedTargets(candidates, protectedIds, context);
    const creationSlots = collectCreationSlots(targets);
    // `edit` needs a target to be admissible at all, so a catalog without one does not publish it:
    // a mode no admission could ever accept would only invite a rejected turn.
    const modes: CreativeRequestMode[] = targets.length > 0 ? ['edit', 'create', 'read-only'] : ['create', 'read-only'];
    // `brief` is published only where `brief.compile` is, so no profile offers a mode it cannot complete.
    if (input.offersBrief === true) {
        modes.push('brief');
    }

    return {
        schemaVersion: 1,
        catalogId,
        revision: projectRevision,
        requestDigest,
        selection,
        unresolvedExplicitReferences,
        modes,
        targets,
        dimensions,
        constraints,
        creationSlots,
    };
}
