/**
 * Split one compensated clip playback at the loop seam it meets (#7610).
 *
 * A compensated strip plays its material `d` seconds late. With a loop
 * `[start, end)` active, each pass plays the loop's own material delayed by
 * `d`, the way every DAW's delay compensation keeps a loop seamless:
 *
 * - material whose original position lies in the loop plays on every pass at
 *   its position + `d`; the part the delay pushes past the loop end lands at
 *   the loop start of every pass a wrap began, at `start + overshoot`, and
 *   never on the pass the transport entered on, which had no pass before it;
 * - material from before the loop start that the delay carries into the loop
 *   plays only on that entry pass;
 * - material at or past the loop end keeps its place, where only a transport
 *   that is not looping reaches it.
 *
 * The engine cuts a playback at the seam itself (its playhead jumps back), so
 * each part here is a plain playback and its `passScope` says which passes it
 * sounds on. A delay as long as the loop or longer pushes material more than a
 * whole pass on; it still lands on the next pass, at its overshoot taken
 * modulo the loop length, because the engine knows passes as "entry" and
 * "after a wrap" and not by number.
 *
 * Every part that is not one of the clip's own edges continues a sound rather
 * than starting or ending one, so it carries no fade there: the clip's own
 * fade in stays on the part holding its head, and its fade out on the part
 * holding its tail, moved with that part when it wraps.
 */

import {
    type AudioGraphClipFade,
    type AudioGraphClipPassScope,
    type AudioGraphClipPlayback,
} from '../../models/AudioGraphBackend';

import { floorDivideFrames } from './floorDivideFrames';

export type LoopSeconds = Readonly<{ startSeconds: number; endSeconds: number }>;

export type SplitPlaybackAtLoopSeamInput = Readonly<{
    playback: AudioGraphClipPlayback;
    /** The delay already in `playback.startTime`, in seconds. */
    delaySeconds: number;
    /** The active loop on the same clock as the playback, or `null`. */
    loop: LoopSeconds | null;
    /** The engine's rate: passes are counted in its whole frames. */
    sampleRate: number;
}>;

type Part = Readonly<{
    /** Where the part sits on the delayed timeline, before any wrap. */
    fromSeconds: number;
    toSeconds: number;
    /** Where the part sounds; differs from `fromSeconds` only for a wrap. */
    atSeconds: number;
    scope: AudioGraphClipPassScope;
}>;

type ClipFadeIn = NonNullable<AudioGraphClipFade['fadeIn']>;
type ClipFadeOut = NonNullable<AudioGraphClipFade['fadeOut']>;

function movedFadeIn(fadeIn: ClipFadeIn, shift: number): ClipFadeIn {
    if (fadeIn.reachesFullAt === undefined) {
        return {};
    }
    return { reachesFullAt: fadeIn.reachesFullAt + shift };
}

/** A fade out moved with its part, never beginning before the part does. */
function movedFadeOut(fadeOut: ClipFadeOut, shift: number, partStartSeconds: number): ClipFadeOut {
    if (fadeOut.beginsAt === undefined) {
        return {};
    }
    return { beginsAt: Math.max(partStartSeconds, fadeOut.beginsAt + shift) };
}

/**
 * The clip's fade in stays on the part holding its head and its fade out on
 * the part holding its tail; a cut edge continues a sound, so it fades not.
 */
function partFade(playback: AudioGraphClipPlayback, part: Part): AudioGraphClipFade {
    const { fadeIn, fadeOut, microFadeSeconds } = playback.fade;
    const shift = part.atSeconds - part.fromSeconds;
    let fade: AudioGraphClipFade = { microFadeSeconds };
    if (fadeIn !== undefined && part.fromSeconds === playback.startTime) {
        fade = { ...fade, fadeIn: movedFadeIn(fadeIn, shift) };
    }
    if (fadeOut !== undefined && part.toSeconds === playback.startTime + playback.durationSeconds) {
        fade = { ...fade, fadeOut: movedFadeOut(fadeOut, shift, part.atSeconds) };
    }
    return fade;
}

function partPlayback(playback: AudioGraphClipPlayback, part: Part): AudioGraphClipPlayback {
    return {
        ...playback,
        startTime: part.atSeconds,
        sourceOffsetSeconds:
            playback.sourceOffsetSeconds + (part.fromSeconds - playback.startTime) * playback.playbackRate,
        durationSeconds: part.toSeconds - part.fromSeconds,
        fade: partFade(playback, part),
        passScope: part.scope,
    };
}

/** The loop in whole frames, the unit the engine cuts its seam on. */
type LoopFrames = Readonly<{ startFrame: number; endFrame: number; lengthFrames: number; sampleRate: number }>;

function loopFrames(loop: LoopSeconds, sampleRate: number): LoopFrames {
    const startFrame = Math.round(loop.startSeconds * sampleRate);
    const endFrame = Math.round(loop.endSeconds * sampleRate);
    return { startFrame, endFrame, lengthFrames: endFrame - startFrame, sampleRate };
}

/**
 * The parts of `[from, to)` past the loop end, each moved to the loop start
 * plus its overshoot modulo the loop length, split where that modulo turns.
 *
 * The passes it crosses are counted once, as an integer range of pass indices
 * in frames, and each part's cut and landing come from its own index; only
 * the outer edges keep the exact seconds they were given, so the parts tile
 * `[from, to)` and their number is the number of passes crossed.
 */
function wrappedParts(fromSeconds: number, toSeconds: number, loop: LoopFrames): Part[] {
    const { startFrame, endFrame, lengthFrames, sampleRate } = loop;
    const fromFrame = Math.round(fromSeconds * sampleRate);
    const toFrame = Math.round(toSeconds * sampleRate);
    if (fromFrame >= toFrame) {
        return [];
    }
    const firstPass = floorDivideFrames(fromFrame - endFrame, lengthFrames);
    const lastPass = floorDivideFrames(toFrame - 1 - endFrame, lengthFrames);
    const parts: Part[] = [];
    for (let pass = firstPass; pass <= lastPass; pass++) {
        const passStartFrame = endFrame + pass * lengthFrames;
        const partFromFrame = Math.max(fromFrame, passStartFrame);
        const partFromSeconds = pass === firstPass ? fromSeconds : passStartFrame / sampleRate;
        const partToSeconds = pass === lastPass ? toSeconds : (passStartFrame + lengthFrames) / sampleRate;
        parts.push({
            fromSeconds: partFromSeconds,
            toSeconds: partToSeconds,
            atSeconds: (startFrame + partFromFrame - passStartFrame) / sampleRate,
            scope: 'after-wrap',
        });
    }
    return parts;
}

export function splitPlaybackAtLoopSeam(input: SplitPlaybackAtLoopSeamInput): AudioGraphClipPlayback[] {
    const { playback, delaySeconds, loop, sampleRate } = input;
    if (!loop || delaySeconds <= 0) {
        return [playback];
    }
    const frames = loopFrames(loop, sampleRate);
    // A loop of no length has no seam to cross; the engine refuses one too.
    if (frames.lengthFrames <= 0) {
        return [playback];
    }
    const headSeconds = playback.startTime;
    const tailSeconds = headSeconds + playback.durationSeconds;
    // The delayed position of the loop start: material before it was written
    // ahead of the loop, material from it on inside the loop or past it.
    const loopMaterialSeconds = loop.startSeconds + delaySeconds;
    const entryEnd = Math.min(tailSeconds, loopMaterialSeconds);
    const reachesIntoLoop = headSeconds < entryEnd && entryEnd > loop.startSeconds;
    const wrapFrom = Math.max(headSeconds, loopMaterialSeconds, loop.endSeconds);
    const wrapTo = Math.min(tailSeconds, loop.endSeconds + delaySeconds);
    if (!reachesIntoLoop && wrapFrom >= wrapTo) {
        return [playback];
    }

    const parts: Part[] = [];
    if (headSeconds < entryEnd) {
        parts.push({
            fromSeconds: headSeconds,
            toSeconds: entryEnd,
            atSeconds: headSeconds,
            scope: reachesIntoLoop ? 'entry-pass' : 'every-pass',
        });
    }
    const everyFrom = Math.max(headSeconds, loopMaterialSeconds);
    if (everyFrom < tailSeconds) {
        parts.push({ fromSeconds: everyFrom, toSeconds: tailSeconds, atSeconds: everyFrom, scope: 'every-pass' });
    }
    parts.push(...wrappedParts(wrapFrom, wrapTo, frames));
    return parts.map((part) => partPlayback(playback, part));
}
