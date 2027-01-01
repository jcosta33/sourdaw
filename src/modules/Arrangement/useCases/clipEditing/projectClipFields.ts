import { CLIP_GAIN_LAW, resolveLevelFields } from '#/utils/audioLevelLaw';
import { copyPartialFadeEndpoints, stripPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';
import { type AppAction, type AppActionType, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Track } from '../../stores/trackStore';
import { clampClipGain } from '../../transformers/clampClipGain';

import { assignClipLoopAnchors } from './assignClipLoopAnchors';
import { clipHasNotesBeforeOffset } from './clipHasNotesBeforeOffset';
import { planClipNudge } from './planClipNudge';
import { planEndTrim } from './planEndTrim';
import { planMidiSlip } from './planMidiSlip';
import { planStartTrim } from './planStartTrim';
import { readEndTrimLoopWrite } from './readEndTrimLoopWrite';
import { readStartTrimAnchorWrite } from './readStartTrimAnchorWrite';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export type ClipFieldReplayContext = Pick<HandlerValidationContext, 'replaysRecordedHistory'>;

/** The edits of one clip's own fields whose result the writer's law plans exactly. */
export type ClipFieldEditAction = ActionOf<
    | 'renameClip'
    | 'muteClip'
    | 'lockClip'
    | 'setClipColor'
    | 'setClipFollowAction'
    | 'setClipFade'
    | 'setClipGain'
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

function projectClipFollowAction(action: ActionOf<'setClipFollowAction'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    if (!clip) {
        return;
    }
    if (action.payload.followAction === null) {
        delete clip.followAction;
    } else {
        clip.followAction = action.payload.followAction;
    }
}

function projectClipFade(action: ActionOf<'setClipFade'>, projected: Track): void {
    const index = projected.clips.findIndex((candidate) => candidate.id === action.payload.clipId);
    const clip = projected.clips[index];
    // The writer refuses a MIDI clip and clamps both fades at zero.
    if (!clip || clip.type === 'midi') {
        return;
    }
    const nextFadeIn = Math.max(0, action.payload.fadeInBeats);
    const nextFadeOut = Math.max(0, action.payload.fadeOutBeats);
    if (action.payload.partialFadeCapture !== undefined) {
        const next = stripPartialFadeEndpoints(
            { ...clip, fadeInBeats: nextFadeIn, fadeOutBeats: nextFadeOut },
            { fadeIn: true, fadeOut: true }
        );
        copyPartialFadeEndpoints(action.payload.partialFadeCapture, next);
        projected.clips[index] = next;
        return;
    }
    projected.clips[index] = stripPartialFadeEndpoints(
        { ...clip, fadeInBeats: nextFadeIn, fadeOutBeats: nextFadeOut },
        {
            fadeIn: nextFadeIn !== clip.fadeInBeats || nextFadeIn === 0,
            fadeOut: nextFadeOut !== clip.fadeOutBeats || nextFadeOut === 0,
        }
    );
}

function projectClipGain(action: ActionOf<'setClipGain'>, projected: Track): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    if (!clip) {
        return;
    }
    const resolved = resolveLevelFields(
        {
            linear: action.payload.gain,
            absoluteDb: action.payload.gainDb,
            deltaDb: action.payload.deltaDb,
        },
        clip.gain,
        CLIP_GAIN_LAW
    );
    // The writer clamps a resolved gain on write, so the projection must
    // clamp it too or a later action in the batch would plan against a
    // gain the store could never actually hold.
    if (resolved.ok) {
        clip.gain = clampClipGain(resolved.linear);
    }
}

function projectClipEnd(
    action: ActionOf<'trimClipEnd'>,
    projected: Track,
    replayContext: ClipFieldReplayContext | undefined
): void {
    const clip = findProjectedClip(projected, action.payload.clipId);
    const loopWrite = readEndTrimLoopWrite(action.payload, replayContext?.replaysRecordedHistory === true);
    const plan = clip && planEndTrim(clip, action.payload.newEndBeat, loopWrite);
    if (clip && plan) {
        clip.endBeat = plan.endBeat;
        for (const key of ['loopLength', 'loopOriginBeat'] as const) {
            if (plan[key] === undefined) {
                delete clip[key];
            } else {
                clip[key] = plan[key];
            }
        }
        if (!Object.hasOwn(plan, 'skipMicroFadeOut')) {
            delete clip.skipMicroFadeOut;
        }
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
    const index = projected.clips.findIndex((candidate) => candidate.id === action.payload.clipId);
    const clip = projected.clips[index];
    // An audio slip is captured whole by its own restore action, so only MIDI slips project.
    if (!clip || action.payload.clipType !== 'midi' || !Number.isFinite(action.payload.offset)) {
        return;
    }
    const plan = planMidiSlip(clip, action.payload.offset, {
        rowLiftBeats: action.payload.rowLiftBeats,
        loopOriginBeat: action.payload.loopOriginBeat,
    });
    if (plan !== 'refused') {
        projected.clips[index] = plan.clip;
    }
}

function projectMidiClipStart(
    action: ActionOf<'trimClipStart'>,
    projected: Track,
    replayContext: ClipFieldReplayContext | undefined
): void {
    const index = projected.clips.findIndex((candidate) => candidate.id === action.payload.clipId);
    const clip = projected.clips[index];
    // An audio trim re-derives its source window through captured state, so a plan that reads it is unknown.
    if (!clip || clip.type === 'audio' || !Number.isFinite(action.payload.newStartBeat)) {
        return;
    }
    const plan = planStartTrim(clip, action.payload.newStartBeat, {
        anchorBeat: readStartTrimAnchorWrite(action.payload, clip, replayContext?.replaysRecordedHistory === true),
        audioOffsetBeats: action.payload.audioOffsetBeats,
        midiOffsetBeats: action.payload.midiOffsetBeats,
        hasNotesBeforeOffset: clipHasNotesBeforeOffset(clip, Math.max(0, action.payload.newStartBeat)),
    });
    if (plan !== null && plan !== 'refused') {
        projected.clips[index] = plan.clip;
    }
}

/** Writes onto the projected track what the edit's writer leaves on the clip it names. */
export function projectClipFields(
    action: ClipFieldEditAction,
    projected: Track,
    replayContext?: ClipFieldReplayContext
): void {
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
        case 'setClipFollowAction':
            projectClipFollowAction(action, projected);
            break;
        case 'setClipFade':
            projectClipFade(action, projected);
            break;
        case 'setClipGain':
            projectClipGain(action, projected);
            break;
        case 'trimClipEnd':
            projectClipEnd(action, projected, replayContext);
            break;
        case 'nudgeClip':
            projectClipNudge(action, projected);
            break;
        case 'trimClipStart':
            projectMidiClipStart(action, projected, replayContext);
            break;
        case 'slipClipContent':
            projectClipSlip(action, projected);
            break;
    }
}
