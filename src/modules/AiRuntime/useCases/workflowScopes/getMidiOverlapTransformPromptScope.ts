import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { getNotesForClip, projectShortMidiOverlapRemoval } from '#/modules/MIDI/useCases';

import {
    type MidiOverlapTransformCapability,
    type MidiOverlapTransformClip,
} from '../../models/MidiOverlapTransformCapability';
import { type ProjectContext } from '../../models/ProjectContext';

const MAXIMUM_OVERLAP_MS = 30 as const;

type MidiOverlapTransformEntry = MidiOverlapTransformClip & {
    expectedTrackFrozen: boolean;
    expectedClipLocked: boolean;
    expectedNotes: readonly MidiClipNoteSnapshot[];
    shortenedNotes: readonly {
        noteId: string;
        previousDuration: number;
        nextDuration: number;
        overlapMs: number;
    }[];
};

export type MidiOverlapTransformRequestScope = {
    status: 'request';
    tempo: number;
    maximumOverlapMs: 30;
    entries: MidiOverlapTransformEntry[];
    selectedClips: MidiOverlapTransformClip[];
    protectedObjects: Array<{ id: string; name: string }>;
    capability?: MidiOverlapTransformCapability;
};

type MidiOverlapTransformPromptScope = { status: 'invalid'; reason: string } | MidiOverlapTransformRequestScope;

function buildMidiOverlapCapability(input: {
    projectRevision: string;
    tempo: number;
    selectedClips: MidiOverlapTransformClip[];
    protectedObjects: Array<{ id: string; name: string }>;
    entries: MidiOverlapTransformEntry[];
}): MidiOverlapTransformCapability {
    return {
        schemaVersion: 1,
        baseRevision: input.projectRevision,
        actionType: 'removeShortMidiOverlaps',
        tempo: input.tempo,
        maximumOverlapMs: MAXIMUM_OVERLAP_MS,
        selectedClips: input.selectedClips,
        protectedClipIds: input.protectedObjects.map(({ id }) => id),
        allowedAction: {
            type: 'removeShortMidiOverlaps',
            exactClipIds: input.entries.map(({ clipId }) => clipId),
            maximumOverlapMs: MAXIMUM_OVERLAP_MS,
            requiredPayloadKeys: ['clipId', 'maximumOverlapMs'],
            forbiddenPayloadKeys: ['notes', 'noteIds', 'durations', 'tempo', 'expectedNotes'],
        },
        constraints: {
            requireCompleteExactClipSet: true,
            requireFreshConfirmation: true,
            overlapGrouping: 'same-pitch-and-channel',
            thresholdComparison: 'strictly-less-than',
            preserveStartsPitchesVelocitiesChannelsExpressionAndArticulation: true,
        },
    };
}

function inspectSelectedMidiOverlapClip(input: {
    clipId: string;
    allClips: ReadonlyArray<{
        clip: ProjectContext['tracks'][number]['clips'][number];
        track: ProjectContext['tracks'][number];
    }>;
    tempo: number;
}):
    | { status: 'invalid'; reason: string }
    | { status: 'non-midi'; protectedObject: { id: string; name: string } }
    | {
          status: 'midi';
          clipSummary: MidiOverlapTransformClip;
          protectedObjects: Array<{ id: string; name: string }>;
          entry?: MidiOverlapTransformEntry;
      } {
    const matches = input.allClips.filter(({ clip }) => clip.id === input.clipId);
    const match = matches[0];
    if (matches.length !== 1 || !match) {
        return {
            status: 'invalid',
            reason: `EX-04 selected clip identity is missing or ambiguous: ${input.clipId}`,
        };
    }

    const { clip, track } = match;
    if (track.kind !== 'midi' || clip.type !== 'midi') {
        return {
            status: 'non-midi',
            protectedObject: { id: input.clipId, name: `${clip.name} (selected non-MIDI clip)` },
        };
    }
    if (track.frozen === true || clip.locked === true) {
        return { status: 'invalid', reason: `EX-04 selected clip is unavailable or protected: ${input.clipId}` };
    }

    const expectedNotes = getNotesForClip(input.clipId).map((note) => structuredClone(note));
    const projected = projectShortMidiOverlapRemoval({
        notes: expectedNotes,
        tempo: input.tempo,
        maximumOverlapMs: MAXIMUM_OVERLAP_MS,
    });
    if (!projected) {
        return {
            status: 'invalid',
            reason: `EX-04 selected clip note topology is invalid or ambiguous: ${input.clipId}`,
        };
    }

    const clipSummary: MidiOverlapTransformClip = {
        trackId: track.id,
        trackName: track.name,
        clipId: input.clipId,
        clipName: clip.name,
        noteCount: expectedNotes.length,
        shortOverlapCount: projected.shortenedNotes.length,
    };
    const protectedObjects: Array<{ id: string; name: string }> = [
        {
            id: `${input.clipId}:non-duration`,
            name: `${clip.name} note starts, pitches, velocities, channels, expression, and articulations`,
        },
        {
            id: `${input.clipId}:overlap-at-or-above-${String(MAXIMUM_OVERLAP_MS)}ms`,
            name: `${clip.name} overlaps exactly at or above ${String(MAXIMUM_OVERLAP_MS)} ms`,
        },
    ];
    if (projected.shortenedNotes.length === 0) {
        protectedObjects.push({ id: input.clipId, name: `${clip.name} (no overlap strictly below 30 ms)` });
        return { status: 'midi', clipSummary, protectedObjects };
    }

    return {
        status: 'midi',
        clipSummary,
        protectedObjects,
        entry: {
            ...clipSummary,
            expectedTrackFrozen: track.frozen ?? false,
            expectedClipLocked: clip.locked ?? false,
            expectedNotes,
            shortenedNotes: projected.shortenedNotes,
        },
    };
}

export function getMidiOverlapTransformPromptScope(
    context: ProjectContext,
    projectRevision?: string
): MidiOverlapTransformPromptScope {
    if (!Number.isFinite(context.tempo) || context.tempo <= 0) {
        return { status: 'invalid', reason: 'EX-04 requires one finite positive project tempo' };
    }
    if (context.selectedClipIds.length === 0) {
        return { status: 'invalid', reason: 'EX-04 requires at least one selected MIDI clip' };
    }
    if (new Set(context.selectedClipIds).size !== context.selectedClipIds.length) {
        return { status: 'invalid', reason: 'EX-04 selected MIDI clip IDs must be unique' };
    }

    const selectedIdSet = new Set(context.selectedClipIds);
    const allClips = context.tracks.flatMap((track) => track.clips.map((clip) => ({ clip, track })));
    const entries: MidiOverlapTransformEntry[] = [];
    const selectedClips: MidiOverlapTransformClip[] = [];
    const protectedObjects: Array<{ id: string; name: string }> = allClips
        .filter(({ clip }) => !selectedIdSet.has(clip.id))
        .map(({ clip }) => ({ id: clip.id, name: `${clip.name} (unselected)` }));

    for (const clipId of context.selectedClipIds) {
        const result = inspectSelectedMidiOverlapClip({ clipId, allClips, tempo: context.tempo });
        if (result.status === 'invalid') {
            return result;
        }
        if (result.status === 'non-midi') {
            protectedObjects.push(result.protectedObject);
            continue;
        }
        selectedClips.push(result.clipSummary);
        protectedObjects.push(...result.protectedObjects);
        if (result.entry) {
            entries.push(result.entry);
        }
    }
    if (selectedClips.length === 0) {
        return { status: 'invalid', reason: 'EX-04 requires at least one selected MIDI clip' };
    }
    if (entries.length === 0) {
        return { status: 'invalid', reason: 'EX-04 found no selected MIDI overlaps strictly below 30 ms' };
    }

    let capability: MidiOverlapTransformCapability | undefined;
    if (projectRevision) {
        capability = buildMidiOverlapCapability({
            projectRevision,
            tempo: context.tempo,
            selectedClips,
            protectedObjects,
            entries,
        });
    }
    return {
        status: 'request',
        tempo: context.tempo,
        maximumOverlapMs: MAXIMUM_OVERLAP_MS,
        entries,
        selectedClips,
        protectedObjects,
        capability,
    };
}
