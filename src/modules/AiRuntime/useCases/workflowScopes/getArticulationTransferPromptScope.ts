import { articulationIdResolvers, getNotesForClip, resolveMidiNoteArticulationId } from '#/modules/MIDI/useCases';

import {
    type ArticulationTransferCapability,
    type ArticulationTransferClipPair,
} from '../../models/ArticulationTransferCapability';
import { type ProjectContext, type ProjectContextSection } from '../../models/ProjectContext';
import { projectMidiArticulationTransfer } from '../../transformers/projectMidiArticulationTransfer';

type ArticulationTransferPromptScope =
    | { status: 'invalid'; reason: string }
    | {
          status: 'request';
          clipPairs: ArticulationTransferClipPair[];
          protectedClipIds: string[];
          capability?: ArticulationTransferCapability;
      };

function normalizeText(value: string): string {
    return value
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function findSection(context: ProjectContext, ordinal: 'one' | 'two'): ProjectContextSection | null {
    const aliases = ordinal === 'one' ? new Set(['chorus one', 'chorus 1']) : new Set(['chorus two', 'chorus 2']);
    const matches = (context.sections ?? []).filter((section) => aliases.has(normalizeText(section.name)));
    const section = matches.length === 1 ? matches[0] : undefined;
    return section ?? null;
}

function validateArticulationClipPair(input: {
    track: ProjectContext['tracks'][number];
    sourceSection: ProjectContextSection;
    targetSection: ProjectContextSection;
    sourceClip: ProjectContext['tracks'][number]['clips'][number];
    targetClip: ProjectContext['tracks'][number]['clips'][number];
}): { status: 'invalid'; reason: string } | { status: 'ok'; deviceType: string } {
    const { track, sourceSection, targetSection, sourceClip, targetClip } = input;
    if (
        sourceClip.startBeat - sourceSection.startBeat !== targetClip.startBeat - targetSection.startBeat ||
        sourceClip.endBeat - sourceClip.startBeat !== targetClip.endBeat - targetClip.startBeat
    ) {
        return { status: 'invalid', reason: `MF-03 chorus clip timing topology differs on track ${track.id}` };
    }
    if (sourceClip.type !== 'midi' || targetClip.type !== 'midi') {
        return { status: 'invalid', reason: `MF-03 requires MIDI chorus clips on track ${track.id}` };
    }
    if (track.frozen === true || sourceClip.locked === true || targetClip.locked === true) {
        return { status: 'invalid', reason: `MF-03 chorus pair is frozen or locked on track ${track.id}` };
    }
    const articulationDevices = track.devices.filter(
        (device) =>
            !device.bypassed && articulationIdResolvers.read('getArticulationTransferPromptScope', device.type) !== null
    );
    const articulationDevice =
        track.devices.length === 1 && articulationDevices.length === 1 ? articulationDevices[0] : undefined;
    if (articulationDevice === undefined) {
        return { status: 'invalid', reason: `MF-03 per-note articulation is unsupported on track ${track.id}` };
    }
    return { status: 'ok', deviceType: articulationDevice.type };
}

function collectTrackArticulationPair(input: {
    track: ProjectContext['tracks'][number];
    sourceSection: ProjectContextSection;
    targetSection: ProjectContextSection;
}):
    | { status: 'invalid'; reason: string }
    | { status: 'skip'; protectedClipIds: string[] }
    | { status: 'pair'; pair: ArticulationTransferClipPair } {
    const { track, sourceSection, targetSection } = input;
    const sourceClips = track.clips.filter(
        (clip) => clip.startBeat >= sourceSection.startBeat && clip.endBeat <= sourceSection.endBeat
    );
    const targetClips = track.clips.filter(
        (clip) => clip.startBeat >= targetSection.startBeat && clip.endBeat <= targetSection.endBeat
    );
    if (sourceClips.length === 0 && targetClips.length === 0) {
        return { status: 'skip', protectedClipIds: track.clips.map((clip) => clip.id) };
    }
    if (track.kind !== 'midi') {
        return {
            status: 'skip',
            protectedClipIds: [...sourceClips.map((clip) => clip.id), ...targetClips.map((clip) => clip.id)],
        };
    }
    const sourceClip = sourceClips.length === 1 ? sourceClips[0] : undefined;
    const targetClip = targetClips.length === 1 ? targetClips[0] : undefined;
    if (sourceClip === undefined || targetClip === undefined) {
        return { status: 'invalid', reason: `MF-03 chorus clip pairing is ambiguous on track ${track.id}` };
    }
    const validated = validateArticulationClipPair({ track, sourceSection, targetSection, sourceClip, targetClip });
    if (validated.status === 'invalid') {
        return validated;
    }
    const notePairs = projectMidiArticulationTransfer({
        sourceNotes: getNotesForClip(sourceClip.id),
        targetNotes: getNotesForClip(targetClip.id),
    });
    if (!notePairs) {
        return { status: 'invalid', reason: `MF-03 note pairing is incomplete or ambiguous on track ${track.id}` };
    }
    const unsupportedSource = notePairs.some(
        (pair) =>
            pair.sourceArticulation !== null &&
            resolveMidiNoteArticulationId({
                deviceType: validated.deviceType,
                articulation: pair.sourceArticulation,
            }) === null
    );
    if (unsupportedSource) {
        return { status: 'invalid', reason: `MF-03 source articulation is unsupported on track ${track.id}` };
    }
    if (notePairs.every((pair) => pair.sourceArticulation === pair.currentTargetArticulation)) {
        return { status: 'skip', protectedClipIds: [] };
    }
    return {
        status: 'pair',
        pair: {
            trackId: track.id,
            trackName: track.name,
            sourceClipId: sourceClip.id,
            sourceClipName: sourceClip.name,
            targetClipId: targetClip.id,
            targetClipName: targetClip.name,
            notePairs,
        },
    };
}

export function getArticulationTransferPromptScope(
    context: ProjectContext,
    projectRevision?: string
): ArticulationTransferPromptScope {
    const sourceSection = findSection(context, 'one');
    const targetSection = findSection(context, 'two');
    if (!sourceSection || !targetSection || sourceSection.id === targetSection.id) {
        return { status: 'invalid', reason: 'MF-03 requires one unambiguous Chorus One and Chorus Two section' };
    }
    if (sourceSection.endBeat - sourceSection.startBeat !== targetSection.endBeat - targetSection.startBeat) {
        return { status: 'invalid', reason: 'MF-03 chorus sections must have equal duration' };
    }

    const clipPairs: ArticulationTransferClipPair[] = [];
    const protectedClipIds: string[] = [];
    for (const track of context.tracks) {
        const result = collectTrackArticulationPair({ track, sourceSection, targetSection });
        if (result.status === 'invalid') {
            return result;
        }
        if (result.status === 'skip') {
            protectedClipIds.push(...result.protectedClipIds);
        } else {
            clipPairs.push(result.pair);
        }
    }
    if (clipPairs.length === 0) {
        return { status: 'invalid', reason: 'MF-03 found no chorus articulation differences to transfer' };
    }
    const exactClipPairs = clipPairs.map((pair) => ({
        sourceClipId: pair.sourceClipId,
        targetClipId: pair.targetClipId,
    }));
    let capability: ArticulationTransferCapability | undefined;
    if (projectRevision !== undefined) {
        capability = {
            schemaVersion: 1,
            baseRevision: projectRevision,
            actionType: 'copyMidiArticulations',
            sourceSection,
            targetSection,
            clipPairs,
            protectedClipIds,
            allowedAction: {
                type: 'copyMidiArticulations',
                exactClipPairs,
                requiredPayloadKeys: ['sourceClipId', 'targetClipId'],
                forbiddenPayloadKeys: ['pitch', 'velocity', 'startBeat', 'duration', 'articulation', 'notePairs'],
            },
            constraints: {
                requireCompleteExactClipPairSet: true,
                requireFreshConfirmation: true,
                preservePitchVelocityTimingAndExpression: true,
            },
        };
    }
    return { status: 'request', clipPairs, protectedClipIds, capability };
}
