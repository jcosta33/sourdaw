import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { getNotesForClip, projectSyncopatedArpeggio } from '#/modules/MIDI/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { type SyncopatedArpeggioCapability } from '../../models/SyncopatedArpeggioCapability';

export type SyncopatedArpeggioRequestScope = {
    status: 'request';
    trackId: string;
    trackName: string;
    clipId: string;
    clipName: string;
    expectedTrackFrozen: boolean;
    expectedClipLocked: boolean;
    expectedNotes: readonly MidiClipNoteSnapshot[];
    addedNotes: readonly Omit<MidiClipNoteSnapshot, 'id'>[];
    protectedObjects: Array<{ id: string; name: string }>;
    capability?: SyncopatedArpeggioCapability;
};

type SyncopatedArpeggioPromptScope = { status: 'invalid'; reason: string } | SyncopatedArpeggioRequestScope;

function buildSyncopatedArpeggioCapability(input: {
    projectRevision: string;
    track: ProjectContext['tracks'][number];
    clip: ProjectContext['tracks'][number]['clips'][number];
    clipId: string;
    expectedNotes: ReturnType<typeof getNotesForClip>;
    projection: NonNullable<ReturnType<typeof projectSyncopatedArpeggio>>;
    protectedObjects: Array<{ id: string; name: string }>;
}): SyncopatedArpeggioCapability {
    return {
        schemaVersion: 1,
        baseRevision: input.projectRevision,
        actionType: 'arpeggiate',
        target: {
            trackId: input.track.id,
            trackName: input.track.name,
            clipId: input.clipId,
            clipName: input.clip.name,
            sourceNoteCount: input.expectedNotes.length,
            addedNoteCount: input.projection.addedNotes.length,
            chordWindows: input.projection.chordWindows.map((window) => ({
                ...window,
                pitches: [...window.pitches],
            })),
        },
        protectedClipIds: input.protectedObjects.map(({ id }) => id),
        allowedAction: {
            type: 'arpeggiate',
            clipId: input.clipId,
            pattern: 'up',
            rate: 8,
            octaves: 1,
            gate: 50,
            requiredPayloadKeys: ['clipId', 'pattern', 'rate', 'octaves', 'gate'],
            forbiddenPayloadKeys: ['notes', 'noteIds', 'expectedNotes', 'addedNotes', 'mode', 'seed'],
        },
        constraints: {
            requireFreshConfirmation: true,
            requireExactSelectedClip: true,
            addWithoutReplacingSourceNotes: true,
            preserveAbsoluteVoicing: true,
            preserveChordBoundaries: true,
            rhythm: 'offbeat-eighths',
        },
    };
}

function findEditableSelectedMidiClip(context: ProjectContext):
    | { status: 'invalid'; reason: string }
    | {
          status: 'ok';
          clipId: string;
          clip: ProjectContext['tracks'][number]['clips'][number];
          track: ProjectContext['tracks'][number];
      } {
    const clipId = context.selectedClipIds[0];
    if (context.selectedClipIds.length !== 1 || clipId === undefined || context.selectedClipId !== clipId) {
        return { status: 'invalid', reason: 'EX-07 requires exactly one selected MIDI clip' };
    }
    const matches = context.tracks.flatMap((track) =>
        track.clips.filter((clip) => clip.id === clipId).map((clip) => ({ clip, track }))
    );
    const match = matches.length === 1 ? matches[0] : undefined;
    if (match === undefined) {
        return { status: 'invalid', reason: `EX-07 selected clip identity is missing or ambiguous: ${clipId}` };
    }
    const { clip, track } = match;
    if (track.kind !== 'midi' || clip.type !== 'midi' || track.frozen === true || clip.locked === true) {
        return { status: 'invalid', reason: `EX-07 selected clip is unavailable or protected: ${clipId}` };
    }
    return { status: 'ok', clipId, clip, track };
}

export function getSyncopatedArpeggioPromptScope(
    context: ProjectContext,
    projectRevision?: string
): SyncopatedArpeggioPromptScope {
    const selected = findEditableSelectedMidiClip(context);
    if (selected.status === 'invalid') {
        return selected;
    }
    const { clipId, clip, track } = selected;
    const expectedNotes = structuredClone(getNotesForClip(clipId));
    const projection = projectSyncopatedArpeggio({ notes: expectedNotes });
    if (!projection) {
        return {
            status: 'invalid',
            reason: `EX-07 selected clip has no unambiguous contiguous chord voicing: ${clipId}`,
        };
    }
    const protectedObjects = [
        ...context.tracks.flatMap((candidateTrack) =>
            candidateTrack.clips
                .filter((candidateClip) => candidateClip.id !== clipId)
                .map((candidateClip) => ({ id: candidateClip.id, name: `${candidateClip.name} (unselected)` }))
        ),
        {
            id: `${clipId}:source-notes`,
            name: `${clip.name} source voicing, velocities, expression, and harmonic boundaries`,
        },
    ];
    let capability: SyncopatedArpeggioCapability | undefined;
    if (projectRevision !== undefined) {
        capability = buildSyncopatedArpeggioCapability({
            projectRevision,
            track,
            clip,
            clipId,
            expectedNotes,
            projection,
            protectedObjects,
        });
    }
    return {
        status: 'request',
        trackId: track.id,
        trackName: track.name,
        clipId,
        clipName: clip.name,
        expectedTrackFrozen: track.frozen ?? false,
        expectedClipLocked: clip.locked ?? false,
        expectedNotes,
        addedNotes: projection.addedNotes,
        protectedObjects,
        capability,
    };
}
