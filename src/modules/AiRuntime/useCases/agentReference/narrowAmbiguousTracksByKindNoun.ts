import { type ProjectContext } from '../../models/ProjectContext';
import { getAgentReferenceCapabilityKind } from '../batchBindings/agentReferenceCapabilityKinds';
import { type AgentReferenceCapability } from '../batchBindings/isAgentReferenceCapabilityCandidate';

import { type AgentReferenceNameForms, type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { type AgentReferenceCandidate } from './getAgentReferenceCandidates';
import { getBestAgentReferenceNameRanges, type AgentReferenceNamedRange } from './getBestAgentReferenceNameRanges';
import { kindNounFitsTrack } from './groundingStrategies/kindNounFitsTrack';
import { listAgentReferenceCandidateNames } from './listAgentReferenceCandidateNames';
import { KIND_OBJECT } from './protectionObjectForms';

const PRECEDING_KIND_NOUN_PATTERN = /(?<![\p{L}\p{M}\p{N}])([\p{L}\p{N}]+)[ \t]+$/u;
const FOLLOWING_KIND_NOUN_PATTERN = /^[ \t]+([\p{L}\p{N}]+)(?![\p{L}\p{M}\p{N}])/u;

type KindNounSpanGroup = {
    range: AgentReferenceTextRange;
    ids: Set<string>;
};

function getAdjacentKindNouns(prompt: string, span: AgentReferenceTextRange): string[] {
    const nouns: string[] = [];
    const preceding = PRECEDING_KIND_NOUN_PATTERN.exec(prompt.slice(0, span.start))?.[1]?.toLocaleLowerCase();
    if (preceding !== undefined && Object.hasOwn(KIND_OBJECT, preceding)) {
        nouns.push(preceding);
    }
    const following = FOLLOWING_KIND_NOUN_PATTERN.exec(prompt.slice(span.end))?.[1]?.toLocaleLowerCase();
    if (following !== undefined && Object.hasOwn(KIND_OBJECT, following)) {
        nouns.push(following);
    }
    return nouns;
}

function disambiguatingKindNounFitsTrack(kindNoun: string, track: ProjectContext['tracks'][number]): boolean {
    if (KIND_OBJECT[kindNoun] === 'track') {
        return track.kind !== 'vca';
    }
    return kindNounFitsTrack(kindNoun, track);
}

function groupBestRangesBySpan(ranges: readonly AgentReferenceNamedRange[]): KindNounSpanGroup[] {
    const groupsByKey = new Map<string, KindNounSpanGroup>();
    for (const range of ranges) {
        const key = `${range.start}:${range.end}`;
        const existing = groupsByKey.get(key);
        if (existing) {
            existing.ids.add(range.id);
        } else {
            groupsByKey.set(key, {
                range: { start: range.start, end: range.end },
                ids: new Set([range.id]),
            });
        }
    }
    return [...groupsByKey.values()];
}

function collectSurvivingIdsForKindNounSpan(
    prompt: string,
    group: KindNounSpanGroup,
    tracksById: ReadonlyMap<string, ProjectContext['tracks'][number]>
): Iterable<string> {
    if (group.ids.size <= 1) {
        return group.ids;
    }
    const adjacentKindNouns = getAdjacentKindNouns(prompt, group.range);
    if (adjacentKindNouns.length === 0) {
        return group.ids;
    }
    const fittedIds: string[] = [];
    for (const candidateId of group.ids) {
        const track = tracksById.get(candidateId);
        if (track && adjacentKindNouns.some((kindNoun) => disambiguatingKindNounFitsTrack(kindNoun, track))) {
            fittedIds.push(candidateId);
        }
    }
    if (fittedIds.length === 0 || fittedIds.length >= group.ids.size) {
        return group.ids;
    }
    return fittedIds;
}

/**
 * When multiple track candidates share an exact-name match on the same surviving span, a kind noun
 * directly adjacent to that span ("Strings VCA", "group Drums", "Strings track") narrows that span's
 * collision to the matching track kind. Outread spans and non-colliding tracks are never narrowed.
 */
export function narrowAmbiguousTracksByKindNoun<TEvidence extends string>(input: {
    prompt: string;
    capability: AgentReferenceCapability;
    context: ProjectContext;
    candidates: readonly AgentReferenceCandidate[];
    evidenceById: Map<string, TEvidence>;
    forms: AgentReferenceNameForms;
}): void {
    const { prompt, capability, context, candidates, evidenceById, forms } = input;
    if (evidenceById.size <= 1 || getAgentReferenceCapabilityKind(capability) !== 'track') {
        return;
    }
    const matchingCandidates = candidates.filter((candidate) => evidenceById.has(candidate.id));
    if (matchingCandidates.some((candidate) => evidenceById.get(candidate.id) !== 'exact-name')) {
        return;
    }

    const bestRanges = getBestAgentReferenceNameRanges(
        prompt,
        listAgentReferenceCandidateNames(matchingCandidates),
        forms
    );
    const tracksById = new Map(context.tracks.map((track) => [track.id, track]));
    const survivingIds = new Set<string>();
    for (const group of groupBestRangesBySpan(bestRanges)) {
        for (const candidateId of collectSurvivingIdsForKindNounSpan(prompt, group, tracksById)) {
            survivingIds.add(candidateId);
        }
    }
    if (survivingIds.size === 0 || survivingIds.size >= evidenceById.size) {
        return;
    }
    for (const candidateId of [...evidenceById.keys()]) {
        if (!survivingIds.has(candidateId)) {
            evidenceById.delete(candidateId);
        }
    }
}
