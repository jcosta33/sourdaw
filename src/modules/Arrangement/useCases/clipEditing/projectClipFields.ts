import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type Track } from '../../stores/trackStore';

import { assignClipLoopAnchors } from './assignClipLoopAnchors';
import { planClipNudge } from './planClipNudge';
import { planEndTrim } from './planEndTrim';
import { planStartTrim } from './planStartTrim';
import { slippedMidiOffset } from './slippedMidiOffset';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

/** The edits of one clip's own fields whose result the writer's law plans exactly. */
export type ClipFieldEditAction = ActionOf<
    | 'renameClip'
    | 'muteClip'
    | 'lockClip'
    | 'setClipColor'
    | 'setClipFade'
    | 'trimClipEnd'
    | 'nudgeClip'
    | 'trimClipStart'
    | 'slipClipContent'
>;

function findProjectedClip(projected: Track, clipId: string) {
    // A clip payload carries no `trackId`, so match the clip by id across whichever track holds it.
    return projected.clips.find((candidate) => candidate.id === clipId);
}

function projectClipName(action: ActionOf<'renameClip'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    if (clip) {
        clip.name = action.payload.name;
    }
}

function projectClipMute(action: ActionOf<'muteClip'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    if (clip) {
        clip.muted = action.payload.muted;
    }
}

function projectClipLock(action: ActionOf<'lockClip'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    if (clip) {
        clip.locked = action.payload.locked;
    }
}

function projectClipColor(action: ActionOf<'setClipColor'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    if (clip) {
        clip.color = action.payload.color;
    }
}

function projectClipFade(action: ActionOf<'setClipFade'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    // The writer refuses a MIDI clip and clamps both fades at zero.
    if (clip && clip.type !== 'midi') {
        clip.fadeInBeats = Math.max(0, action.payload.fadeInBeats);
        clip.fadeOutBeats = Math.max(0, action.payload.fadeOutBeats);
    }
}

function projectClipEnd(action: ActionOf<'trimClipEnd'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    const plan = clip && planEndTrim(clip, action.payload.newEndBeat);
    if (clip && plan) {
        clip.endBeat = plan.endBeat;
    }
}

function projectClipNudge(action: ActionOf<'nudgeClip'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    if (!clip) {
        return;
    }
    const placement = planClipNudge(clip, action.payload.beats, action.payload.placement);
    clip.startBeat = placement.startBeat;
    clip.endBeat = placement.endBeat;
    assignClipLoopAnchors(clip, placement);
}

function projectClipSlip(action: ActionOf<'slipClipContent'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    // An audio slip is captured whole by its own restore action, so only the MIDI offset projects.
    if (!clip || action.payload.clipType !== 'midi' || !Number.isFinite(action.payload.offset)) {
        return;
    }
    clip.midiOffsetBeats = slippedMidiOffset(action.payload, clip);
}

function projectMidiClipStart(action: ActionOf<'trimClipStart'>, projected: Track): void {
    const index = projected.clips.findIndex((candidate) => candidate.id === action.payload.clipId);
    const clip = projected.clips[index];
    // An audio trim re-derives its source window through captured state, so a plan that reads it is unknown.
    if (!clip || clip.type === 'audio' || !Number.isFinite(action.payload.newStartBeat)) {
        return;
    }
    const loopOriginBeat =
        action.payload.appliedLoopOriginBeat === undefined
            ? action.payload.loopOriginBeat
            : action.payload.appliedLoopOriginBeat;
    const plan = planStartTrim(clip, action.payload.newStartBeat, {
        anchorBeat: loopOriginBeat,
        audioOffsetBeats: action.payload.audioOffsetBeats,
        midiOffsetBeats: action.payload.midiOffsetBeats,
    });
    if (plan !== null && plan !== 'refused') {
        projected.clips[index] = plan.clip;
    }
}

/** Writes onto the projected track what the edit's writer leaves on the clip it names. */
export function projectClipFields(action: ClipFieldEditAction, projected: Track): void {
    switch (action.type) {
        case 'renameClip':
            projectClipName(action, projected);
            break;
        case 'muteClip':
            projectClipMute(action, projected);
            break;
        case 'lockClip':
            projectClipLock(action, projected);
            break;
        case 'setClipColor':
            projectClipColor(action, projected);
            break;
        case 'setClipFade':
            projectClipFade(action, projected);
            break;
        case 'trimClipEnd':
            projectClipEnd(action, projected);
            break;
        case 'nudgeClip':
            projectClipNudge(action, projected);
            break;
        case 'trimClipStart':
            projectMidiClipStart(action, projected);
            break;
        case 'slipClipContent':
            projectClipSlip(action, projected);
            break;
    }
}
