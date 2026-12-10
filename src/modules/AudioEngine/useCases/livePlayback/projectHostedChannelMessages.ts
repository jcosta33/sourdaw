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

import { resolveFrozenMidiControllerPasses, type MidiStoreState } from '#/modules/MIDI/stores';

import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';
import {
    type OfflineChannelBendProjector,
    type OfflineClipControllerProjector,
    type OfflineRegisteredParameterChaseProjector,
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
    /** `null` when the composition root configured none, or for a render that chases nothing: no RPN or NRPN state is then chased. */
    projectChasedRegisteredParameters: OfflineRegisteredParameterChaseProjector | null;
}>;

type ProjectHostedChannelStreamInput = Readonly<{
    /** The track's playing MIDI clips, comped, in the order its scheduler posts them. */
    clips: readonly ResolvedClip[];
    source: HostedChannelMessageSource;
    projectBeatToSeconds: (beat: number) => number;
    sampleRate: number;
}>;

type ProjectHostedChannelMessagesInput = ProjectHostedChannelStreamInput &
    Readonly<{
        /** The half-open stretch of the engine clock the programme covers. */
        span: Readonly<{ startSeconds: number; endSeconds: number }>;
    }>;

type StoredRowPass = Parameters<OfflineChannelBendProjector>[0]['clips'][number];

/**
 * The passes whose stored rows a clip plays, in posting order. A frozen take
 * keeps its rows in the source window it was frozen from rather than in the
 * clip maps, so it plays one pass per repeat read from that window, as the
 * live scheduler plays it; any other clip is one pass over its own rows.
 */
function storedRowPasses(clip: ResolvedClip, source: HostedChannelMessageSource): readonly StoredRowPass[] {
    if (clip.midiTakeSource) {
        return resolveFrozenMidiControllerPasses(clip);
    }
    return [
        {
            clip,
            controlChanges: source.ccByClipId[clip.id] ?? [],
            pitchBends: source.pitchBendByClipId[clip.id] ?? [],
        },
    ];
}

/** The sample frame a position names, the rounding the writer indexes with. */
export function frameAt(time: number, sampleRate: number): number {
    return Math.round(time * sampleRate);
}

function controllerMessages(input: ProjectHostedChannelStreamInput): AudioGraphMidiChannelEvent[] {
    const { projectClipControllers } = input.source;
    if (!projectClipControllers) {
        return [];
    }
    const moves = input.clips
        .flatMap((clip) => storedRowPasses(clip, input.source))
        .flatMap((pass) =>
            projectClipControllers({
                controlChanges: pass.controlChanges,
                clip: pass.clip,
                fromBeat: pass.clip.startBeat,
                toBeat: pass.clip.endBeat,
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
    return moves.map(({ move, time }) => ({
        time,
        channel: move.channel,
        message: { kind: 'control-change', controller: move.controller, value: move.value },
    }));
}

function bendMessages(input: ProjectHostedChannelStreamInput): AudioGraphMidiChannelEvent[] {
    const { projectChannelBend } = input.source;
    if (!projectChannelBend) {
        return [];
    }
    const clips = input.clips
        .flatMap((clip) => storedRowPasses(clip, input.source))
        .filter((pass) => pass.pitchBends.length > 0);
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
 * Every channel message the target's clips store, controllers then bends, each
 * in posting order and none dropped for lying outside a span. It is what the
 * chase folds, because the state in force at a position is written by messages
 * behind it.
 */
export function projectHostedChannelStream(input: ProjectHostedChannelStreamInput): AudioGraphMidiChannelEvent[] {
    return [...controllerMessages(input), ...bendMessages(input)];
}

/** The messages of a stream that fall inside the half-open span, in posting order. */
export function channelMessagesInSpan(
    stream: readonly AudioGraphMidiChannelEvent[],
    span: Readonly<{ startSeconds: number; endSeconds: number }>
): AudioGraphMidiChannelEvent[] {
    return stream.filter((event) => event.time >= span.startSeconds && event.time < span.endSeconds);
}

/**
 * The channel messages a hosted instrument's track plays over the span, in
 * posting order: controllers, then bends, each sorted by time within its kind.
 */
export function projectHostedChannelMessages(input: ProjectHostedChannelMessagesInput): AudioGraphMidiChannelEvent[] {
    return channelMessagesInSpan(projectHostedChannelStream(input), input.span);
}
