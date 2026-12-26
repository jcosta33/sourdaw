import { captureActiveBranchReference } from '#/modules/CrdtDocument/useCases';
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { getNotesForClip } from '#/modules/MIDI/useCases';

import { type DrumPreviewBranchesCapability } from '../../models/DrumPreviewBranchesCapability';
import { type ProjectContext, type ProjectContextSection, type ProjectContextTrack } from '../../models/ProjectContext';

type DrumPreviewRoleEntry = {
    trackId: string;
    trackName: string;
    expectedTrackFrozen: boolean;
    clipId: string;
    clipName: string;
    expectedClipLocked: boolean;
    expectedNotes: readonly MidiClipNoteSnapshot[];
};

export type DrumPreviewBranchesRequestScope = {
    status: 'request';
    sourceBranchId: string;
    sourceHeads: string[];
    expectedDocuments: Array<{ docId: string; heads: string[] }>;
    expectedBranchState: {
        activeBranchId: string;
        branches: Array<{
            branchId: string;
            name: string;
            rootDocId: string;
            sourceBranchId: string | null;
            createdAt: number;
            createdFromHeads: string[];
            note: string;
        }>;
    };
    section: { id: string; name: string; startBeat: number; endBeat: number };
    kick: DrumPreviewRoleEntry;
    snare: DrumPreviewRoleEntry;
    hiHat: DrumPreviewRoleEntry;
    protectedObjects: Array<{ id: string; name: string }>;
    capability?: DrumPreviewBranchesCapability;
};

type DrumPreviewBranchesPromptScope = { status: 'invalid'; reason: string } | DrumPreviewBranchesRequestScope;

function getRoleEntry(
    tracks: readonly ProjectContextTrack[],
    role: 'kick' | 'snare' | 'hi-hat',
    section: { startBeat: number; endBeat: number }
): DrumPreviewRoleEntry | null {
    const matches = tracks.filter(
        (track) => (track.kind === 'audio' || track.kind === 'midi') && track.canonicalRole?.role === role
    );
    const track = matches.length === 1 ? matches[0] : undefined;
    if (track === undefined || track.kind !== 'midi' || track.frozen === true) {
        return null;
    }
    const clips = track.clips.filter(
        (clip) => clip.type === 'midi' && clip.startBeat === section.startBeat && clip.endBeat === section.endBeat
    );
    const clip = clips.length === 1 ? clips[0] : undefined;
    if (clip === undefined || clip.locked === true) {
        return null;
    }
    const expectedNotes = structuredClone(getNotesForClip(clip.id));
    if (expectedNotes.length < 2) {
        return null;
    }
    return {
        trackId: track.id,
        trackName: track.name,
        expectedTrackFrozen: track.frozen ?? false,
        clipId: clip.id,
        clipName: clip.name,
        expectedClipLocked: clip.locked ?? false,
        expectedNotes,
    };
}

function buildDrumPreviewBranchesCapability(input: {
    projectRevision: string;
    activeBranch: NonNullable<ReturnType<typeof captureActiveBranchReference>>;
    section: NonNullable<ProjectContext['sections']>[number];
    kick: DrumPreviewRoleEntry;
    snare: DrumPreviewRoleEntry;
    hiHat: DrumPreviewRoleEntry;
    protectedObjects: Array<{ id: string; name: string }>;
}): DrumPreviewBranchesCapability {
    return {
        schemaVersion: 1,
        baseRevision: input.projectRevision,
        actionType: 'createDrumPreviewBranches',
        sourceBranch: { branchId: input.activeBranch.activeBranchId, rootHeads: input.activeBranch.rootHeads },
        section: { ...input.section, barCount: 8 },
        roles: {
            kick: {
                trackId: input.kick.trackId,
                clipId: input.kick.clipId,
                noteCount: input.kick.expectedNotes.length,
            },
            snare: {
                trackId: input.snare.trackId,
                clipId: input.snare.clipId,
                noteCount: input.snare.expectedNotes.length,
            },
            hiHat: {
                trackId: input.hiHat.trackId,
                clipId: input.hiHat.clipId,
                noteCount: input.hiHat.expectedNotes.length,
            },
        },
        recipes: ['ghost-note-pocket', 'half-time-space', 'syncopated-hats'],
        protectedObjectIds: input.protectedObjects.map(({ id }) => id),
        allowedAction: {
            type: 'createDrumPreviewBranches',
            sectionId: input.section.id,
            candidateCount: 3,
            varyingRoles: ['snare', 'hi-hat'],
            requiredPayloadKeys: ['sectionId', 'candidateCount', 'varyingRoles'],
            forbiddenPayloadKeys: ['branchIds', 'rootDocIds', 'noteIds', 'kickNotes', 'snareNotes', 'hiHatNotes'],
        },
        constraints: {
            requireCompleteExactCandidateSet: true,
            requireFreshConfirmation: true,
            applicationAssignsBranchAndNoteIds: true,
            preserveKickExactly: true,
            preserveEveryUnrequestedObject: true,
            varyOnlySnareAndHiHatProgramming: true,
        },
    };
}

function findUniqueEightBarSection(
    context: ProjectContext
): { status: 'invalid'; reason: string } | { status: 'ok'; section: ProjectContextSection } {
    const [numerator, denominator] = context.timeSignature;
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || numerator <= 0 || denominator <= 0) {
        return { status: 'invalid', reason: 'EX-05 requires one valid project time signature' };
    }
    const sectionLength = 8 * numerator * (4 / denominator);
    const sections = (context.sections ?? []).filter(
        (section) =>
            Number.isFinite(section.startBeat) &&
            Number.isFinite(section.endBeat) &&
            section.endBeat - section.startBeat === sectionLength
    );
    const section = sections.length === 1 ? sections[0] : undefined;
    if (section === undefined) {
        return { status: 'invalid', reason: 'EX-05 requires exactly one unambiguous eight-bar section' };
    }
    return { status: 'ok', section };
}

export function getDrumPreviewBranchesPromptScope(
    context: ProjectContext,
    projectRevision?: string
): DrumPreviewBranchesPromptScope {
    const sectionResult = findUniqueEightBarSection(context);
    if (sectionResult.status === 'invalid') {
        return sectionResult;
    }
    const { section } = sectionResult;
    const kick = getRoleEntry(context.tracks, 'kick', section);
    const snare = getRoleEntry(context.tracks, 'snare', section);
    const hiHat = getRoleEntry(context.tracks, 'hi-hat', section);
    if (!kick || !snare || !hiHat) {
        return {
            status: 'invalid',
            reason: 'EX-05 requires one exact editable MIDI Kick, Snare, and Hi-Hat clip spanning the section',
        };
    }
    const activeBranch = captureActiveBranchReference();
    if (!activeBranch) {
        return { status: 'invalid', reason: 'EX-05 requires one active project branch' };
    }
    const changedTrackIds = new Set([snare.trackId, hiHat.trackId]);
    const protectedObjects = context.tracks
        .filter((track) => !changedTrackIds.has(track.id))
        .map((track) => ({ id: track.id, name: `${track.name} (unchanged in every candidate)` }));
    protectedObjects.push(
        { id: kick.clipId, name: `${kick.clipName} kick pattern (exactly preserved)` },
        {
            id: `${snare.trackId}:non-programming`,
            name: `${snare.trackName} routing, devices, automation, and track state`,
        },
        {
            id: `${hiHat.trackId}:non-programming`,
            name: `${hiHat.trackName} routing, devices, automation, and track state`,
        }
    );
    let capability: DrumPreviewBranchesCapability | undefined;
    if (projectRevision !== undefined) {
        capability = buildDrumPreviewBranchesCapability({
            projectRevision,
            activeBranch,
            section,
            kick,
            snare,
            hiHat,
            protectedObjects,
        });
    }
    return {
        status: 'request',
        sourceBranchId: activeBranch.activeBranchId,
        sourceHeads: activeBranch.rootHeads,
        expectedDocuments: activeBranch.documents,
        expectedBranchState: activeBranch.branchState,
        section,
        kick,
        snare,
        hiHat,
        protectedObjects,
        capability,
    };
}
