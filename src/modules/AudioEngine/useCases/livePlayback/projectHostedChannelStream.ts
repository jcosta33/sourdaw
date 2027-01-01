/**
 * The stored channel messages of a hosted instrument's track, projected whole
 * (#7297, #7685): controllers then bends, in the placements the Web Audio
 * carriers already use. The span a programme plays them over is
 * the programme's.
 */

import { resolveFrozenMidiControllerPasses, type MidiStoreState } from '#/modules/MIDI/stores';
import { PITCH_BEND_CENTER } from '#/utils/midiData';

import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';
import { type OfflineRegisteredParameterChaseProjector } from '../../models/RegisteredParameterChase';
import {
    type OfflineChannelBendProjector,
    type OfflineClipControllerProjector,
} from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type ResolvedClip } from '../offlineRender/resolveTrackClipsWithComping';

import { secondsToFrames } from './secondsToFrames';

export type HostedChannelMessageSource = Readonly<{
    ccByClipId: MidiStoreState['ccByClipId'];
    pitchBendByClipId: MidiStoreState['pitchBendByClipId'];
    /** `null` when the composition root configured none: no controller is then sent. */
    projectClipControllers: OfflineClipControllerProjector | null;
    /** `null` when the composition root configured none: no bend is then sent. */
    projectChannelBend: OfflineChannelBendProjector | null;
    /** The fold the chase restores RPN and NRPN state with, or `'none'` for a render that runs no entry chase. */
    registeredParameterChase: OfflineRegisteredParameterChaseProjector | 'none';
}>;

export type ProjectHostedChannelStreamInput = Readonly<{
    /** The track's playing MIDI clips, comped, in the order its scheduler posts them. */
    clips: readonly ResolvedClip[];
    source: HostedChannelMessageSource;
    projectBeatToSeconds: (beat: number) => number;
    sampleRate: number;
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
            secondsToFrames(left.time, input.sampleRate) - secondsToFrames(right.time, input.sampleRate) ||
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
        message: { kind: 'pitch-bend', value: point.value + PITCH_BEND_CENTER },
    }));
}

/**
 * Every channel message the target's clips store, in frame order (controllers
 * ahead of bends on one frame, each kind in posting order) and none dropped for
 * lying outside a span. It is what the chase folds, because the state in force at
 * a position is written by messages behind it.
 */
export function projectHostedChannelStream(input: ProjectHostedChannelStreamInput): AudioGraphMidiChannelEvent[] {
    const messages = [...controllerMessages(input), ...bendMessages(input)];
    // The fold's last write is the last in this order, so a bend a Reset All
    // Controllers follows must come after it. The sort is stable: on one frame
    // the controllers stay ahead of the bends.
    return messages.sort(
        (left, right) => secondsToFrames(left.time, input.sampleRate) - secondsToFrames(right.time, input.sampleRate)
    );
}
