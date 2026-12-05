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
 * The split is made in the engine's whole frames. The engine places a
 * playback by rounding its start and its length separately, so two parts
 * that meet at a fractional second can leave a frame between them or sound
 * one twice. Each cut is therefore rounded once, and both parts that meet
 * there are stated from that one frame: a part's start and length are whole
 * frames, its end is its neighbour's start, and the parts together hold the
 * frames the uncut playback would. The wrapped stretch ends where the delayed
 * loop start is cut, so after a fold it meets the part that starts there.
 * A part's source entry is its distance from the head in frames, at the
 * playback's rate, so the material runs on across a cut to within the
 * engine's own rounding of a source offset.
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
    /** The engine's rate: every cut is made in its whole frames. */
    sampleRate: number;
}>;

type Part = Readonly<{
    /** Where the part sits on the delayed timeline, before any wrap. */
    fromFrame: number;
    toFrame: number;
    /** Where the part sounds; differs from `fromFrame` only for a wrap. */
    atFrame: number;
    scope: AudioGraphClipPassScope;
}>;

/** The playback's own edges in whole frames, as the engine places it uncut. */
type PlaybackFrames = Readonly<{ headFrame: number; tailFrame: number; sampleRate: number }>;

type ClipFadeIn = NonNullable<AudioGraphClipFade['fadeIn']>;
type ClipFadeOut = NonNullable<AudioGraphClipFade['fadeOut']>;

/** `seconds_to_frames` in `graph.rs`, the rounding the engine places a playback with. */
function secondsToFrames(seconds: number, sampleRate: number): number {
    return Math.round(seconds * sampleRate);
}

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
function partFade(playback: AudioGraphClipPlayback, part: Part, edges: PlaybackFrames): AudioGraphClipFade {
    const { fadeIn, fadeOut, microFadeSeconds } = playback.fade;
    const shift = (part.atFrame - part.fromFrame) / edges.sampleRate;
    let fade: AudioGraphClipFade = { microFadeSeconds };
    if (fadeIn !== undefined && part.fromFrame === edges.headFrame) {
        fade = { ...fade, fadeIn: movedFadeIn(fadeIn, shift) };
    }
    if (fadeOut !== undefined && part.toFrame === edges.tailFrame) {
        fade = { ...fade, fadeOut: movedFadeOut(fadeOut, shift, part.atFrame / edges.sampleRate) };
    }
    return fade;
}

function partPlayback(playback: AudioGraphClipPlayback, part: Part, edges: PlaybackFrames): AudioGraphClipPlayback {
    const { headFrame, sampleRate } = edges;
    return {
        ...playback,
        startTime: part.atFrame / sampleRate,
        sourceOffsetSeconds:
            playback.sourceOffsetSeconds + ((part.fromFrame - headFrame) / sampleRate) * playback.playbackRate,
        durationSeconds: (part.toFrame - part.fromFrame) / sampleRate,
        fade: partFade(playback, part, edges),
        passScope: part.scope,
    };
}

/** The loop in whole frames, the unit the engine cuts its seam on. */
type LoopFrames = Readonly<{ startFrame: number; endFrame: number; lengthFrames: number }>;

function loopFrames(loop: LoopSeconds, sampleRate: number): LoopFrames {
    const startFrame = secondsToFrames(loop.startSeconds, sampleRate);
    const endFrame = secondsToFrames(loop.endSeconds, sampleRate);
    return { startFrame, endFrame, lengthFrames: endFrame - startFrame };
}

/**
 * The parts of `[fromFrame, toFrame)` past the loop end, each moved to the
 * loop start plus its overshoot modulo the loop length, split where that
 * modulo turns. The passes it crosses are counted once, as an integer range
 * of pass indices, so the parts tile the stretch and their number is the
 * number of passes crossed.
 */
function wrappedParts(fromFrame: number, toFrame: number, loop: LoopFrames): Part[] {
    const { startFrame, endFrame, lengthFrames } = loop;
    if (fromFrame >= toFrame) {
        return [];
    }
    const firstPass = floorDivideFrames(fromFrame - endFrame, lengthFrames);
    const lastPass = floorDivideFrames(toFrame - 1 - endFrame, lengthFrames);
    const parts: Part[] = [];
    for (let pass = firstPass; pass <= lastPass; pass++) {
        const passStartFrame = endFrame + pass * lengthFrames;
        const partFromFrame = Math.max(fromFrame, passStartFrame);
        parts.push({
            fromFrame: partFromFrame,
            toFrame: Math.min(toFrame, passStartFrame + lengthFrames),
            atFrame: startFrame + partFromFrame - passStartFrame,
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
    const headFrame = secondsToFrames(playback.startTime, sampleRate);
    const edges: PlaybackFrames = {
        headFrame,
        tailFrame: headFrame + secondsToFrames(playback.durationSeconds, sampleRate),
        sampleRate,
    };
    // The delayed position of the loop start: material before it was written
    // ahead of the loop, material from it on inside the loop or past it. The
    // stretch the delay pushes past the loop end is as long, so it folds back
    // to end exactly here.
    const cutFrame = secondsToFrames(loop.startSeconds + delaySeconds, sampleRate);
    const overhangEndFrame = frames.endFrame + cutFrame - frames.startFrame;
    const entryEnd = Math.min(edges.tailFrame, cutFrame);
    const reachesIntoLoop = headFrame < entryEnd && entryEnd > frames.startFrame;
    const wrapFrom = Math.max(headFrame, cutFrame, frames.endFrame);
    const wrapTo = Math.min(edges.tailFrame, overhangEndFrame);
    if (!reachesIntoLoop && wrapFrom >= wrapTo) {
        return [playback];
    }

    const parts: Part[] = [];
    if (headFrame < entryEnd) {
        parts.push({
            fromFrame: headFrame,
            toFrame: entryEnd,
            atFrame: headFrame,
            scope: reachesIntoLoop ? 'entry-pass' : 'every-pass',
        });
    }
    const everyFrom = Math.max(headFrame, cutFrame);
    if (everyFrom < edges.tailFrame) {
        parts.push({ fromFrame: everyFrom, toFrame: edges.tailFrame, atFrame: everyFrom, scope: 'every-pass' });
    }
    parts.push(...wrappedParts(wrapFrom, wrapTo, frames));
    return parts.map((part) => partPlayback(playback, part, edges));
}
