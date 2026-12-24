import { type ProjectContext } from '../../models/ProjectContext';

import { type Range, type Slot } from './readProtectionSlots';

/** A project reference the masking blanked, with the ids of the objects its name denotes. */
export type NamedRange = Range & { denotes: ReadonlySet<string> };

/** The project references a slot states that name something other than tracks and VCA tracks with members. */
function readNonTrackReferences(
    slot: Slot,
    references: readonly NamedRange[],
    trackIds: ReadonlySet<string>,
    context: ProjectContext
): Range[] {
    const populatedVcaIds = new Set(
        context.tracks.map((track) => track.vcaGroupId).filter((id): id is string => typeof id === 'string')
    );
    const groupIds = new Set(
        context.tracks.filter((track) => track.kind === 'vca' && populatedVcaIds.has(track.id)).map(({ id }) => id)
    );
    function namesTracks(id: string): boolean {
        return trackIds.has(id) || groupIds.has(id);
    }
    const stated = references.filter((reference) => reference.start >= slot.start && reference.end <= slot.end);
    return stated
        .filter((reference) => !Array.from(reference.denotes).every(namesTracks))
        .map(({ start, end }) => ({ start, end }));
}

/** The VCA track and member tracks of every VCA group the slot names. */
function readVcaMemberTracks(
    references: readonly NamedRange[],
    slot: Range,
    vcaGroups: ReadonlyMap<string, readonly string[]>,
    unreadContinuations: readonly Range[]
): string[] {
    return references
        .filter(
            (reference) =>
                reference.start >= slot.start &&
                reference.end <= slot.end &&
                !unreadContinuations.some((range) => reference.start < range.end && reference.end > range.start)
        )
        .flatMap((reference) => Array.from(reference.denotes).flatMap((id) => vcaGroups.get(id) ?? []));
}

function buildVcaGroupMemberMap(context: ProjectContext): Map<string, string[]> {
    return new Map(
        context.tracks
            .filter((track) => track.kind === 'vca')
            .map((vcaTrack) => [
                vcaTrack.id,
                [
                    vcaTrack.id,
                    ...context.tracks
                        .filter((candidate) => candidate.vcaGroupId === vcaTrack.id)
                        .map((candidate) => candidate.id),
                ],
            ])
    );
}

/** Whether a reference unambiguously denotes one VCA track and nothing else. */
function isUniqueVcaReference(reference: NamedRange, vcaTrackIds: ReadonlySet<string>): boolean {
    const [onlyId] = reference.denotes;
    return reference.denotes.size === 1 && onlyId !== undefined && vcaTrackIds.has(onlyId);
}

export const slotReferences = {
    buildVcaGroupMemberMap,
    isUniqueVcaReference,
    readNonTrackReferences,
    readVcaMemberTracks,
} as const;
