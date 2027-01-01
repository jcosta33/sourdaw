import { clipSelectionStore, trackStore } from '#/modules/Arrangement/stores';
import { projectRevisionMatchesLiveIgnoringSaveWrites } from '#/modules/CrdtDocument/useCases';
import { DEFAULT_TEMPO_BPM } from '#/modules/Transport/stores';

import { projectStore } from '../stores/projectStore';

import { readMusicalContent } from './readMusicalContent';
import { isSemanticProjectIdentityReady } from './semanticProjectIndex';
import { semanticProjectQueryBounding } from './semanticProjectQueryBounding';
import { semanticProjectQueryFilters } from './semanticProjectQueryFilters';
import { semanticRangeOverlaps } from './semanticRangeOverlap';

import type {
    SemanticIndexEntity,
    SemanticProjectIndexSnapshot,
    SemanticProjectQueryFilters,
    SemanticProjectQueryInput,
    SemanticQueryItem,
} from '../models/SemanticProjectQuery';

export type RetainedSemanticEntity = { item: SemanticIndexEntity; signature: string };
export type RetainedSemanticSnapshot = Map<string, RetainedSemanticEntity>;

const { boundedValues, pushWarning } = semanticProjectQueryBounding;
const { entityMatchesFilters, inferredNameConfidence } = semanticProjectQueryFilters;

function getSemanticProjectId(): string {
    const project = projectStore.value;
    if (!isSemanticProjectIdentityReady(project)) {
        throw new Error('Semantic query requires a canonical project identity');
    }
    return project.projectId;
}

function toQueryItem(entity: SemanticIndexEntity, filters?: SemanticProjectQueryFilters): SemanticQueryItem {
    const {
        signature: _signature,
        tags: _tags,
        deviceCategories: _deviceCategories,
        routeFromIds: _routeFromIds,
        routeToIds: _routeToIds,
        ...item
    } = entity;
    return {
        ...item,
        inferredConfidence: inferredNameConfidence(entity.name, filters?.fuzzyName),
    };
}

function createProjectSummaryTracks(snapshot: SemanticProjectIndexSnapshot, warnings: string[]) {
    const tracks = snapshot.tracks.filter((entity) => entity.kind === 'track');
    const summaries = tracks.map((entity) => ({
        id: entity.id,
        name: entity.name,
        kind: entity.trackKind,
        roles: entity.roles,
        canonicalRole: entity.canonicalRole,
        deviceTypes: entity.deviceTypes,
        outputId: entity.outputId,
        sendBusIds: entity.sendBusIds,
        muted: entity.muted,
        soloed: entity.soloed,
        locked: entity.locked,
    }));
    return boundedValues(summaries, 'Project track summary', warnings);
}

function addUnresolvedQuestionWarnings(project: typeof projectStore.value, warnings: string[]): void {
    const questions = project?.productionBrief.unresolvedQuestions ?? [];
    const unresolvedWarnings = boundedValues(questions, 'Production brief warnings', warnings).map(
        (question) => question.statement
    );
    for (const warning of unresolvedWarnings) {
        pushWarning(warnings, warning);
    }
}

function createProjectSummarySections(snapshot: SemanticProjectIndexSnapshot, warnings: string[]) {
    const sections = snapshot.sections.filter((entity) => entity.kind === 'section');
    return boundedValues(sections, 'Project section summary', warnings).map((entity) => ({
        id: entity.id,
        name: entity.name,
        startBeat: entity.startBeat,
        endBeat: entity.endBeat,
    }));
}

function selectedClipIdsForSummary(warnings: string[]): string[] {
    const selection = clipSelectionStore.value;
    if (!selection) {
        return boundedValues([], 'Selected clips', warnings);
    }
    const clipIds = [...selection.selectedClipIds];
    if (selection.selectedClipId) {
        clipIds.push(selection.selectedClipId);
    }
    return boundedValues([...new Set(clipIds)], 'Selected clips', warnings);
}

function summaryLocks(project: typeof projectStore.value, warnings: string[]) {
    const locks = project?.productionBrief.locks ?? [];
    return structuredClone(boundedValues(locks, 'Production locks', warnings));
}

function summaryDecisions(project: typeof projectStore.value, warnings: string[]) {
    const decisions = project?.productionBrief.decisions ?? [];
    return structuredClone(boundedValues(decisions, 'Production decisions', warnings));
}

function createProjectSummary(snapshot: SemanticProjectIndexSnapshot, warnings: string[]): SemanticQueryItem {
    const project = projectStore.value;
    const transport = snapshot.tempo.find((item) => item.id === 'tempo-base');
    const tracks = createProjectSummaryTracks(snapshot, warnings);
    addUnresolvedQuestionWarnings(project, warnings);
    return {
        id: getSemanticProjectId(),
        kind: 'project-summary',
        name: project?.name ?? 'Untitled Project',
        revision: snapshot.revision,
        tempo: transport?.tempo ?? DEFAULT_TEMPO_BPM,
        meter: transport?.meter ?? [4, 4],
        sections: createProjectSummarySections(snapshot, warnings),
        selection: {
            trackId: trackStore.value?.selectedTrackId ?? null,
            clipIds: selectedClipIdsForSummary(warnings),
        },
        tracks,
        locks: summaryLocks(project, warnings),
        decisions: summaryDecisions(project, warnings),
        warnings: [...warnings],
    };
}

function createSectionItem(
    snapshot: SemanticProjectIndexSnapshot,
    section: SemanticIndexEntity,
    filters: SemanticProjectQueryFilters | undefined,
    warnings: string[]
): SemanticQueryItem {
    const startBeat = section.startBeat ?? 0;
    const endBeat = section.endBeat ?? startBeat;
    function overlaps(entity: SemanticIndexEntity): boolean {
        return (
            entity.startBeat !== undefined &&
            entity.endBeat !== undefined &&
            semanticRangeOverlaps(entity.startBeat, entity.endBeat, startBeat, endBeat)
        );
    }
    const overlappingTracks = snapshot.tracks.filter((entity) => entity.kind === 'clip' && overlaps(entity));
    const trackParents = overlappingTracks.map((entity) => entity.parentId).filter((id): id is string => Boolean(id));
    return {
        ...toQueryItem(section, filters),
        trackIds: boundedValues([...new Set(trackParents)], 'Section track IDs', warnings),
        clipIds: boundedValues(
            overlappingTracks.map((entity) => entity.id),
            'Section clip IDs',
            warnings
        ),
        automationLaneIds: boundedValues(
            snapshot.automation.filter(overlaps).map((entity) => entity.id),
            'Section automation lanes',
            warnings
        ),
        markerIds: boundedValues(
            snapshot.sections
                .filter((entity) => entity.kind === 'marker' && overlaps(entity))
                .map((entity) => entity.id),
            'Section markers',
            warnings
        ),
    };
}

function createSectionItems(
    snapshot: SemanticProjectIndexSnapshot,
    filters: SemanticProjectQueryFilters | undefined,
    warnings: string[]
): SemanticQueryItem[] {
    const sections = snapshot.sections.filter((entity) => entity.kind === 'section');
    const matchingSections = sections.filter(
        (entity) => filters?.sectionId === undefined || entity.id === filters.sectionId
    );
    const filteredSections = matchingSections.filter((entity) => entityMatchesFilters(entity, filters));
    return filteredSections.map((section) => createSectionItem(snapshot, section, filters, warnings));
}

function createSelectionItems(snapshot: SemanticProjectIndexSnapshot): SemanticQueryItem[] {
    return snapshot.tracks
        .filter((entity) => entity.selected)
        .toSorted((left, right) => {
            if (left.kind === right.kind) {
                return left.id.localeCompare(right.id);
            }
            return left.kind === 'track' ? -1 : 1;
        })
        .map((entity) => toQueryItem(entity));
}

type CreateDiffItemsInput = {
    snapshot: SemanticProjectIndexSnapshot;
    sinceRevision: string | undefined;
    filters: SemanticProjectQueryFilters | undefined;
    warnings: string[];
    retainedSnapshots: ReadonlyMap<string, RetainedSemanticSnapshot>;
};

function createDiffItems(input: CreateDiffItemsInput): SemanticQueryItem[] {
    const { snapshot, sinceRevision, filters, warnings, retainedSnapshots } = input;
    if (!sinceRevision) {
        throw new Error('A diff query requires sinceRevision');
    }
    const before = retainedSnapshots.get(sinceRevision);
    if (!before) {
        warnings.push('The requested revision is outside the retained semantic diff window.');
        return [];
    }
    const currentEntities = snapshot.entities.filter((entity) => entityMatchesFilters(entity, filters));
    const current = new Map(currentEntities.map((entity) => [`${entity.kind}:${entity.id}`, entity]));
    const previousEntries = Array.from(before.entries());
    const filteredPreviousEntries = previousEntries.filter(([, previous]) =>
        entityMatchesFilters(previous.item, filters)
    );
    const filteredBefore = new Map(filteredPreviousEntries);
    const changes: SemanticQueryItem[] = [];
    for (const [key, entity] of current) {
        const previous = filteredBefore.get(key);
        if (!previous) {
            changes.push({ id: entity.id, kind: entity.kind, change: 'added' });
            continue;
        }
        if (previous.signature !== entity.signature) {
            changes.push({ id: entity.id, kind: entity.kind, change: 'updated' });
        }
    }
    for (const [key, previous] of filteredBefore) {
        if (!current.has(key)) {
            changes.push({ id: previous.item.id, kind: previous.item.kind, change: 'removed' });
        }
    }
    return changes.toSorted((left, right) => `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`));
}

function selectItems(
    input: SemanticProjectQueryInput,
    snapshot: SemanticProjectIndexSnapshot,
    warnings: string[],
    retainedSnapshots: ReadonlyMap<string, RetainedSemanticSnapshot>
): SemanticQueryItem[] {
    if (input.type === 'musical-content') {
        if (
            input.expectedRevision === undefined ||
            !projectRevisionMatchesLiveIgnoringSaveWrites(input.expectedRevision)
        ) {
            throw new Error('Stale musical content revision');
        }
        return readMusicalContent(input);
    }
    if (input.type === 'project-summary') {
        return [createProjectSummary(snapshot, warnings)];
    }
    if (input.type === 'selection') {
        return createSelectionItems(snapshot).filter((item) => {
            const entity = snapshot.entities.find(
                (candidate) => candidate.id === item.id && candidate.kind === item.kind
            );
            return entity ? entityMatchesFilters(entity, input.filters) : false;
        });
    }
    if (input.type === 'routing-graph') {
        return snapshot.routing
            .filter((entity) => entityMatchesFilters(entity, input.filters))
            .map((entity) => toQueryItem(entity));
    }
    if (input.type === 'section') {
        return createSectionItems(snapshot, input.filters, warnings);
    }
    if (input.type === 'tempo') {
        return snapshot.tempo
            .filter((entity) => entityMatchesFilters(entity, input.filters))
            .map((entity) => toQueryItem(entity));
    }
    if (input.type === 'history') {
        return snapshot.history
            .filter((entity) => entityMatchesFilters(entity, input.filters))
            .map((entity) => toQueryItem(entity));
    }
    if (input.type === 'diff') {
        return createDiffItems({
            snapshot,
            sinceRevision: input.sinceRevision,
            filters: input.filters,
            warnings,
            retainedSnapshots,
        });
    }
    const entities = snapshot.entities.filter(
        (entity) =>
            entity.kind !== 'output-route' &&
            entity.kind !== 'send' &&
            entity.kind !== 'sidechain-route' &&
            entity.kind !== 'tempo' &&
            entity.kind !== 'tempo-change' &&
            entity.kind !== 'meter-change' &&
            entity.kind !== 'history-entry'
    );
    const filteredEntities = entities.filter((entity) => entityMatchesFilters(entity, input.filters));
    return filteredEntities.map((entity) => toQueryItem(entity, input.filters));
}

export const semanticProjectQueryItems = {
    getSemanticProjectId,
    toQueryItem,
    createProjectSummary,
    createSectionItems,
    createSelectionItems,
    createDiffItems,
    selectItems,
};
