import { markerStore } from '#/modules/Arrangement/stores';

import {
    MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH,
    type SemanticIndexEntity,
    type SemanticProjectQueryFilters,
} from '../models/SemanticProjectQuery';

import { semanticRangeOverlaps } from './semanticRangeOverlap';

function normalizeText(value: string): string {
    return value
        .normalize('NFKD')
        .replaceAll(/[\u0300-\u036F]/g, '')
        .toLocaleLowerCase()
        .replaceAll(/[^a-z0-9]+/g, ' ')
        .trim();
}

function editDistance(left: string, right: string): number {
    const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
        const current = [leftIndex];
        for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
            const substitution =
                (previous[rightIndex - 1] ?? 0) + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
            current[rightIndex] = Math.min(
                (previous[rightIndex] ?? 0) + 1,
                (current[rightIndex - 1] ?? 0) + 1,
                substitution
            );
        }
        previous.splice(0, previous.length, ...current);
    }
    return previous[right.length] ?? 0;
}

function inferredNameConfidence(name: string | undefined, fuzzyName: string | undefined): number {
    if (!fuzzyName) {
        return 1;
    }
    if (!name) {
        return 0;
    }
    const normalizedName = normalizeText(name).slice(0, MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH);
    const normalizedQuery = normalizeText(fuzzyName).slice(0, MAX_SEMANTIC_QUERY_FILTER_TEXT_LENGTH);
    if (normalizedName.includes(normalizedQuery) || normalizedQuery.includes(normalizedName)) {
        return 1;
    }
    const longest = Math.max(normalizedName.length, normalizedQuery.length);
    return longest === 0 ? 1 : Math.max(0, 1 - editDistance(normalizedName, normalizedQuery) / longest);
}

function overlapsFilterRange(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters): boolean {
    if (filters.startBeat === undefined && filters.endBeat === undefined) {
        return true;
    }
    if (entity.startBeat === undefined || entity.endBeat === undefined) {
        return false;
    }
    const startBeat = filters.startBeat ?? Number.NEGATIVE_INFINITY;
    const endBeat = filters.endBeat ?? Number.POSITIVE_INFINITY;
    return semanticRangeOverlaps(entity.startBeat, entity.endBeat, startBeat, endBeat);
}

function matchesTextFilters(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters): boolean {
    if (filters.stableId !== undefined && entity.id !== filters.stableId) {
        return false;
    }
    if (filters.exactName !== undefined && normalizeText(entity.name ?? '') !== normalizeText(filters.exactName)) {
        return false;
    }
    const confidence = inferredNameConfidence(entity.name, filters.fuzzyName);
    if (filters.fuzzyName !== undefined && confidence < (filters.minInferredConfidence ?? 0.6)) {
        return false;
    }
    if (filters.minInferredConfidence !== undefined && confidence < filters.minInferredConfidence) {
        return false;
    }
    return true;
}

function matchesClassificationFilters(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters): boolean {
    if (filters.kind !== undefined && entity.kind !== filters.kind && entity.trackKind !== filters.kind) {
        return false;
    }
    if (filters.tag !== undefined && !entity.tags.includes(filters.tag)) {
        return false;
    }
    if (filters.role !== undefined && !entity.roles.includes(filters.role)) {
        return false;
    }
    if (filters.parentId !== undefined && entity.parentId !== filters.parentId) {
        return false;
    }
    return true;
}

function matchesRangeFilters(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters): boolean {
    if (!overlapsFilterRange(entity, filters)) {
        return false;
    }
    if (filters.sectionId === undefined) {
        return true;
    }
    const section = markerStore.value?.sections.find((candidate) => candidate.id === filters.sectionId);
    if (!section || entity.startBeat === undefined || entity.endBeat === undefined) {
        return false;
    }
    return semanticRangeOverlaps(entity.startBeat, entity.endBeat, section.startBeat, section.endBeat);
}

function matchesOptionalValue<TValue>(actual: TValue, expected: TValue | undefined): boolean {
    return expected === undefined || actual === expected;
}

function matchesFlagFilters(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters): boolean {
    return (
        matchesOptionalValue(entity.selected, filters.selected) &&
        matchesOptionalValue(entity.locked, filters.locked) &&
        matchesOptionalValue(entity.muted, filters.muted) &&
        matchesOptionalValue(entity.soloed, filters.soloed)
    );
}

function matchesMembership(values: readonly string[], expected: string | undefined): boolean {
    return expected === undefined || values.includes(expected);
}

function matchesMembershipFilters(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters): boolean {
    return (
        matchesMembership(entity.deviceTypes, filters.deviceType) &&
        matchesMembership(entity.deviceCategories, filters.deviceCategory) &&
        matchesMembership(entity.routeFromIds, filters.routeFromId) &&
        matchesMembership(entity.routeToIds, filters.routeToId)
    );
}

function matchesContentFilters(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters): boolean {
    return (
        matchesOptionalValue(entity.hasAutomation, filters.hasAutomation) &&
        matchesOptionalValue(entity.contentType, filters.contentType) &&
        matchesOptionalValue(entity.assetType, filters.assetType)
    );
}

function entityMatchesFilters(entity: SemanticIndexEntity, filters: SemanticProjectQueryFilters | undefined): boolean {
    if (!filters) {
        return true;
    }
    if (!matchesTextFilters(entity, filters)) {
        return false;
    }
    if (!matchesClassificationFilters(entity, filters)) {
        return false;
    }
    if (!matchesRangeFilters(entity, filters)) {
        return false;
    }
    if (!matchesFlagFilters(entity, filters)) {
        return false;
    }
    if (!matchesMembershipFilters(entity, filters)) {
        return false;
    }
    return matchesContentFilters(entity, filters);
}

export const semanticProjectQueryFilters = {
    normalizeText,
    editDistance,
    inferredNameConfidence,
    overlapsFilterRange,
    entityMatchesFilters,
};
