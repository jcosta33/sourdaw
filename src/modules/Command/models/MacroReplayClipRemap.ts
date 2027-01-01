import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type MacroReplayIdMappings } from './MacroReplayIdMappings';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export function remapClip(
    action: ActionOf<
        | 'moveClip'
        | 'restoreClipPlacement'
        | 'removeClip'
        | 'renameClip'
        | 'trimClipStart'
        | 'trimClipEnd'
        | 'restoreAudioClipStartTrim'
        | 'restoreAudioClipSlip'
        | 'slipClipContent'
        | 'discardDrawnClip'
        | 'restoreDrawnClip'
        | 'setClipGainEnvelope'
        | 'toggleClipGainEnvelope'
        | 'addGainEnvelopePoint'
        | 'removeGainEnvelopePoint'
        | 'resetClipGainEnvelope'
        | 'setClipFade'
        | 'normalizeClip'
        | 'reverseClip'
        | 'restoreReversedClip'
        | 'nudgeClip'
        | 'setClipGain'
        | 'setClipColor'
        | 'setClipFollowAction'
        | 'setClipDenoiseAudio'
        | 'lockClip'
        | 'exportMidi'
        | 'setClipLoop'
        | 'restoreClipLoop'
        | 'setClipLoopLength'
        | 'restoreClipLoopLength'
        | 'setClipStretchMode'
        | 'setClipStretchRatio'
        | 'restoreClipStretchState'
        | 'fitClipToBeats'
        | 'muteClip'
        | 'stripSilence'
        | 'arpeggiate'
        | 'detectTransients'
        | 'quantizeTransients'
        | 'enableWarping'
        | 'setClipWarpState'
        | 'detachPatternInstance'
        | 'quantizeNotes'
        | 'removeShortMidiOverlaps'
        | 'quantizeNoteLengths'
        | 'transposeNotes'
        | 'humanizeNotes'
        | 'invertNotes'
        | 'retrogradeNotes'
        | 'scaleVelocities'
        | 'scaleAllVelocities'
        | 'setAllVelocities'
        | 'extractGroove'
        | 'applyGroove'
        | 'addNotes'
        | 'openElasticEditor'
        | 'elasticAddMarker'
        | 'setWarpAlgorithm'
        | 'setWarpPitchShift'
        | 'audioToMidi'
        | 'detectTempo'
        | 'detectKey'
        | 'completeMidi'
        | 'variationMidi'
        | 'generateBassline'
        | 'commitPitchEdit'
        | 'restoreClipFileId'
        | 'discardRecording'
    >,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
}

export function remapMoveClips(action: ActionOf<'moveClips'>, mappings: MacroReplayIdMappings): void {
    action.payload.moves = action.payload.moves.map((move) => ({
        ...move,
        clipId: mappings.clipIds.get(move.clipId) ?? move.clipId,
    }));
}

export function remapRestoreClipMoves(action: ActionOf<'restoreClipMoves'>, mappings: MacroReplayIdMappings): void {
    action.payload.movedClips = action.payload.movedClips.map((move) => ({
        ...move,
        clipId: mappings.clipIds.get(move.clipId) ?? move.clipId,
    }));
    action.payload.neighborShifts = action.payload.neighborShifts.map((shift) => ({
        ...shift,
        clipId: mappings.clipIds.get(shift.clipId) ?? shift.clipId,
    }));
}

export function remapRestoreMidiClipNotes(
    action: ActionOf<'restoreMidiClipNotes'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
    if (action.payload.articulationReplayGuard) {
        action.payload.articulationReplayGuard.sourceClipId =
            mappings.clipIds.get(action.payload.articulationReplayGuard.sourceClipId) ??
            action.payload.articulationReplayGuard.sourceClipId;
    }
}

export function remapRestorePatternInstanceLink(
    action: ActionOf<'restorePatternInstanceLink'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
    if (action.payload.expected.parentClipId.present) {
        action.payload.expected.parentClipId.value =
            mappings.clipIds.get(action.payload.expected.parentClipId.value) ??
            action.payload.expected.parentClipId.value;
    }
    if (action.payload.replacement.parentClipId.present) {
        action.payload.replacement.parentClipId.value =
            mappings.clipIds.get(action.payload.replacement.parentClipId.value) ??
            action.payload.replacement.parentClipId.value;
    }
}

export function remapCrossfadeClips(
    action: ActionOf<'crossfadeClips' | 'restoreCrossfadeClips'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipAId = mappings.clipIds.get(action.payload.clipAId) ?? action.payload.clipAId;
    action.payload.clipBId = mappings.clipIds.get(action.payload.clipBId) ?? action.payload.clipBId;
}

export function remapCopyMidiArticulations(
    action: ActionOf<'copyMidiArticulations'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.sourceClipId = mappings.clipIds.get(action.payload.sourceClipId) ?? action.payload.sourceClipId;
    action.payload.targetClipId = mappings.clipIds.get(action.payload.targetClipId) ?? action.payload.targetClipId;
}

export function remapGrooveAssignment(action: ActionOf<'assignGrooveTemplate'>, mappings: MacroReplayIdMappings): void {
    if (action.payload.consumerType === 'clip') {
        action.payload.consumerId = mappings.clipIds.get(action.payload.consumerId) ?? action.payload.consumerId;
    }
}

export function remapRestoreGrooveAssignment(
    action: ActionOf<'restoreGrooveAssignment'>,
    mappings: MacroReplayIdMappings
): void {
    if (action.payload.consumerType === 'clip') {
        action.payload.consumerId = mappings.clipIds.get(action.payload.consumerId) ?? action.payload.consumerId;
    }
    if (action.payload.assignment?.consumerType === 'clip') {
        action.payload.assignment.consumerId =
            mappings.clipIds.get(action.payload.assignment.consumerId) ?? action.payload.assignment.consumerId;
    }
    if (action.payload.expectedAssignment?.consumerType === 'clip') {
        action.payload.expectedAssignment.consumerId =
            mappings.clipIds.get(action.payload.expectedAssignment.consumerId) ??
            action.payload.expectedAssignment.consumerId;
    }
}

export function remapRelinkClipAudioSources(
    action: ActionOf<'relinkClipAudioSources'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.targets = action.payload.targets.map((target) => ({
        ...target,
        clipId: mappings.clipIds.get(target.clipId) ?? target.clipId,
    }));
}
