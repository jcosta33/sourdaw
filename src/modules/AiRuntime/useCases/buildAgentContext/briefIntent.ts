import { buildAgentContextValueFunctions, MAX_BRIEF_ENTRIES_PER_FIELD } from './contextValues';

import type { ProjectContext } from '../../models/ProjectContext';

const { boundedString } = buildAgentContextValueFunctions;

function isRelevantLock(
    lock: NonNullable<ProjectContext['productionBrief']>['locks'][number],
    context: ProjectContext
): boolean {
    if (lock.scope.kind === 'project') {
        return true;
    }
    if (lock.scope.kind === 'track') {
        return lock.scope.trackId === context.selectedTrackId;
    }
    if (lock.scope.kind === 'object') {
        return (
            lock.scope.objectId === context.selectedTrackId ||
            lock.scope.objectId === context.selectedClipId ||
            context.selectedClipIds.includes(lock.scope.objectId)
        );
    }
    return false;
}

type BriefIntent = NonNullable<ProjectContext['productionBrief']>;

/** The newest entries of one brief field, so a later request reads the intent written last. */
function newestBriefEntries<Entry>(entries: readonly Entry[]): Entry[] {
    return entries.slice(-MAX_BRIEF_ENTRIES_PER_FIELD);
}

function boundBriefStatements(entries: BriefIntent['preferences']) {
    return newestBriefEntries(entries).map((entry) => ({
        id: entry.id,
        scope: entry.scope,
        statement: boundedString(entry.statement),
    }));
}

function countOmittedBriefIntent(brief: BriefIntent): number {
    return [brief.hardConstraints, brief.preferences, brief.sectionGoals, brief.trackRoles].reduce(
        (omitted, entries) => omitted + Math.max(0, entries.length - MAX_BRIEF_ENTRIES_PER_FIELD),
        0
    );
}

/**
 * The brief's written intent beside its locks, for a delta turn alone. A full turn closes with the
 * project context, which already carries the whole brief (the local profile its intent fields), so
 * stating it here too would spend the window twice and move the hosted bytes a provider's prompt
 * cache reads. A delta turn carries no project context, so without this a correction round would
 * plan blind to the brief's constraints, preferences, section goals and track roles.
 */
function readDeltaBriefIntent(brief: BriefIntent) {
    return {
        hardConstraints: boundBriefStatements(brief.hardConstraints),
        preferences: boundBriefStatements(brief.preferences),
        sectionGoals: newestBriefEntries(brief.sectionGoals).map((goal) => ({
            id: goal.id,
            sectionId: goal.sectionId,
            statement: boundedString(goal.statement),
        })),
        trackRoles: newestBriefEntries(brief.trackRoles).map((role) => ({
            id: role.id,
            trackId: role.trackId,
            role: role.role,
        })),
        omittedIntentCount: countOmittedBriefIntent(brief),
    };
}

export const buildAgentContextBriefFunctions = {
    isRelevantLock,
    readDeltaBriefIntent,
} as const;
