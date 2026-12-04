/**
 * The stored controllers and pitch bend a hosted instrument plays (#7297).
 *
 * A clip's controller rows (mod wheel, expression, sustain and every other CC,
 * the RPN messages that set a bend range among them) and its pitch-bend rows
 * reach a hosted CLAP or VST3 instrument as the MIDI channel messages they
 * are, in the same `schedule-midi` as the notes, so the engine hands each one
 * over on the frame it was written for.
 *
 * Every placement is the one the Web Audio carriers already use: a controller
 * through `projectClipControllers` (the live scheduler's projection, which
 * plays a clip's loop passes, offset, carry and closing-line pedal lift) and a
 * bend through `projectChannelBend` (the same passes, in posting order). Both
 * are the composition root's, taken as values for the reason the note
 * projectors are. A beat becomes a time through the clock the notes are placed
 * on, so a controller written under a note lands on that note's frame.
 *
 * The engine's built-in instrument bodies voice keys alone, so no message is
 * addressed to one; channel pressure has no stored row and so no producer.
 */

import { type MidiStoreState } from '#/modules/MIDI/stores';

import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';
import {
    type OfflineChannelBendProjector,
    type OfflineClipControllerProjector,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type ResolvedClip } from '../offlineRender/resolveTrackClipsWithComping';

/** The unsigned wheel position a signed 14-bit bend delta of `0` sits on. */
const PITCH_BEND_CENTRE = 8192;

export type HostedChannelMessageSource = Readonly<{
    ccByClipId: MidiStoreState['ccByClipId'];
    pitchBendByClipId: MidiStoreState['pitchBendByClipId'];
    /** `null` when the composition root configured none: no controller is then sent. */
    projectClipControllers: OfflineClipControllerProjector | null;
    /** `null` when the composition root configured none: no bend is then sent. */
    projectChannelBend: OfflineChannelBendProjector | null;
}>;

type ProjectHostedChannelMessagesInput = Readonly<{
    /** The track's playing MIDI clips, comped, in the order its scheduler posts them. */
    clips: readonly ResolvedClip[];
    source: HostedChannelMessageSource;
    projectBeatToSeconds: (beat: number) => number;
    sampleRate: number;
    /** The half-open stretch of the engine clock the programme covers. */
    span: Readonly<{ startSeconds: number; endSeconds: number }>;
}>;

/**
 * A frozen take keeps its rows in the source window it was frozen from rather
 * than in the clip maps, so a clip carrying one sends no stored controller.
 */
function storedRowClips(clips: readonly ResolvedClip[]): readonly ResolvedClip[] {
    return clips.filter((clip) => !clip.midiTakeSource);
}

function frameAt(time: number, sampleRate: number): number {
    return Math.round(time * sampleRate);
}

function controllerMessages(input: ProjectHostedChannelMessagesInput): AudioGraphMidiChannelEvent[] {
    const { projectClipControllers, ccByClipId } = input.source;
    if (!projectClipControllers) {
        return [];
    }
    const moves = storedRowClips(input.clips).flatMap((clip) =>
        projectClipControllers({
            controlChanges: ccByClipId[clip.id] ?? [],
            clip,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        }).map((move) => ({ move, time: input.projectBeatToSeconds(move.beat) }))
    );
    // A clip's closing-line lift plays ahead of the moves of a clip starting on
    // that frame, as the live scheduler posts them, so the clip that follows
    // has the last word. The sort is stable, so each clip keeps its own order.
    moves.sort(
        (left, right) =>
            frameAt(left.time, input.sampleRate) - frameAt(right.time, input.sampleRate) ||
            Number(right.move.closesClip) - Number(left.move.closesClip)
    );
    return withTimesNonDecreasing(moves, input.sampleRate).map(({ move, time }) => ({
        time,
        channel: move.channel,
        message: { kind: 'control-change', controller: move.controller, value: move.value },
    }));
}

/**
 * Frame order can put a float-later move ahead of a float-earlier one on the
 * same frame. A move is lowered to the time of the move after it on its frame,
 * so the times never decrease and the chronological merge keeps this order.
 * The move stays on its frame; a move on another frame is left alone.
 */
function withTimesNonDecreasing<Moved extends { time: number }>(moves: readonly Moved[], sampleRate: number): Moved[] {
    const ordered = [...moves];
    for (let index = ordered.length - 2; index >= 0; index -= 1) {
        const current = ordered[index];
        const next = ordered[index + 1];
        if (
            current &&
            next &&
            current.time > next.time &&
            frameAt(current.time, sampleRate) === frameAt(next.time, sampleRate)
        ) {
            ordered[index] = { ...current, time: next.time };
        }
    }
    return ordered;
}

function bendMessages(input: ProjectHostedChannelMessagesInput): AudioGraphMidiChannelEvent[] {
    const { projectChannelBend, ccByClipId, pitchBendByClipId } = input.source;
    if (!projectChannelBend) {
        return [];
    }
    const clips = storedRowClips(input.clips).flatMap((clip) => {
        const pitchBends = pitchBendByClipId[clip.id];
        if (!pitchBends?.length) {
            return [];
        }
        return [{ clip, controlChanges: ccByClipId[clip.id] ?? [], pitchBends }];
    });
    if (clips.length === 0) {
        return [];
    }
    return projectChannelBend({
        clips,
        frameAtBeat: (beat) => input.projectBeatToSeconds(beat) * input.sampleRate,
    }).map((point) => ({
        time: input.projectBeatToSeconds(point.beat),
        channel: point.channel,
        message: { kind: 'pitch-bend', value: point.value + PITCH_BEND_CENTRE },
    }));
}

/**
 * The channel messages a hosted instrument's track plays over the span, in
 * posting order: controllers, then bends, each sorted by time within its kind.
 */
export function projectHostedChannelMessages(input: ProjectHostedChannelMessagesInput): AudioGraphMidiChannelEvent[] {
    const { span } = input;
    return [...controllerMessages(input), ...bendMessages(input)].filter(
        (event) => event.time >= span.startSeconds && event.time < span.endSeconds
    );
}
