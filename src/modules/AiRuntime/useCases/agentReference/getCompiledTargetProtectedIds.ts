import { type ProjectContext } from '../../models/ProjectContext';
import { type BoundRequestProtections } from '../../models/ProposalGroundingBasis';

import { getAgentReferenceCapabilityKind } from './agentReferenceCapabilityKinds';
import { blankRanges } from './blankRanges';
import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { getApplicationProtectedObjects } from './getApplicationProtectedObjects';
import { maskNumericTrackNonPositions } from './maskNumericTrackNonPositions';
import { readExplicitProtections, stateProtectionClauses } from './readExplicitProtections';
import { readNumericTrackPositionIds } from './readNumericTrackPositionIds';
import { readStatedNaming } from './readStatedNaming';
import { resolveAgentReference, type ResolveAgentReferenceInput } from './resolveAgentReference';

type Capability = ResolveAgentReferenceInput['capability'];

type ReferenceReader = (
    text: string,
    capability: Capability,
    context: ProjectContext,
    dependencyId?: string
) => string[];

/**
 * Objects of the capability the text names by literal id or whole name, refers to as the
 * selection, or (for tracks) states by numeric position.
 */
function readReferencedIds(
    text: string,
    capability: Capability,
    context: ProjectContext,
    dependencyId?: string
): string[] {
    const selectedIds = resolveAgentReference({
        prompt: text,
        assertedId: undefined,
        capability,
        context,
        dependencyId,
    })
        .candidates.filter((candidate) => candidate.evidence.includes('selection'))
        .map((candidate) => candidate.id);
    let numericTrackIds: string[] = [];
    if (getAgentReferenceCapabilityKind(capability) === 'track') {
        numericTrackIds = readNumericTrackPositionIds(maskNumericTrackNonPositions(text, context), context);
    }
    return [
        ...new Set([
            ...readStatedNaming(text, capability, context, dependencyId).ids,
            ...selectedIds,
            ...numericTrackIds,
        ]),
    ];
}

/** Keeps proven whole protections separate from conservative generic restriction matches. */
export function getCompiledTargetProtectedIds(input: {
    actionName?: string;
    capability: Capability;
    compilerExcludedIds: ReadonlySet<string>;
    context: ProjectContext;
    dependencyId?: string;
    getTrackOwnedObjectIds: (trackId: string, context: ProjectContext) => string[];
    negatedActionRanges: readonly (AgentReferenceTextRange & { actionTypes: readonly string[] })[];
    prompt: string;
    readWithNamedOwners: (
        read: ReferenceReader,
        query: { text: string; capability: Capability; context: ProjectContext; dependencyId?: string }
    ) => string[];
    requestProtections?: BoundRequestProtections;
    restrictionRanges: readonly AgentReferenceTextRange[];
}): { protectedIds: ReadonlySet<string>; genericRestrictionIds: ReadonlySet<string> } {
    const {
        actionName,
        capability,
        compilerExcludedIds,
        context,
        dependencyId,
        getTrackOwnedObjectIds,
        negatedActionRanges,
        prompt,
        readWithNamedOwners,
    } = input;
    const protectedIds = new Set(compilerExcludedIds);
    let wholeObjects: ReturnType<typeof getApplicationProtectedObjects>;
    let consumed: AgentReferenceTextRange[];
    if (input.requestProtections !== undefined) {
        wholeObjects = input.requestProtections.facts.protectedUnchanged;
        consumed = input.requestProtections.resolvedTrackClauses;
    } else {
        const reading = readExplicitProtections(prompt, context);
        wholeObjects = [
            ...getApplicationProtectedObjects({ actions: [], context, prompt }),
            ...context.tracks
                .filter((track) => reading.protectedTrackIds.includes(track.id))
                .map(({ id, name }) => ({ id, name })),
        ];
        consumed = reading.resolvedTrackClauses;
    }
    for (const object of wholeObjects) {
        protectedIds.add(object.id);
        for (const ownedId of getTrackOwnedObjectIds(object.id, context)) {
            protectedIds.add(ownedId);
        }
    }
    // Whole owners are transferred before their source clauses are masked. Control facets remain
    // enforced after grounding against the actual mutation owners, never as blanket exclusions.
    const matchingNegatedRanges = negatedActionRanges.filter(
        (range) => actionName === undefined || range.actionTypes.includes(actionName)
    );
    const genericRestrictionIds = new Set<string>();
    // A negated state verb clause whose every member binds is held per control by the protection reader, so its names
    // restrict no other state of their owners ("don't mute Keys or solo Drums, mute Drums" admits the Drums mute).
    const resolvedStateClauses = stateProtectionClauses.readResolved(prompt, context);
    const genericRestrictions = blankRanges(prompt, [...consumed, ...resolvedStateClauses], ' ');
    for (const range of [...input.restrictionRanges, ...matchingNegatedRanges]) {
        const restriction = genericRestrictions.slice(range.start, range.end);
        for (const id of readWithNamedOwners(readReferencedIds, {
            text: restriction,
            capability,
            context,
            dependencyId,
        })) {
            genericRestrictionIds.add(id);
        }
        // "leave Bass Verse unchanged" protects the clip, not every object on a track named Bass.
        const trackRestriction = blankRanges(
            restriction,
            readStatedNaming(restriction, capability, context, dependencyId).nameRanges,
            ' '
        );
        for (const trackId of readReferencedIds(trackRestriction, 'track', context)) {
            genericRestrictionIds.add(trackId);
            for (const ownedId of getTrackOwnedObjectIds(trackId, context)) {
                genericRestrictionIds.add(ownedId);
            }
        }
    }
    return { protectedIds, genericRestrictionIds };
}
