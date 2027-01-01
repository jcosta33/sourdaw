import { type AudioGraphStripReport } from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';

import { type HostedEffectActivations } from './prepareHostedEffectSplices';
import { type LiveGraphMonitorMode } from './projectLiveGraphTopology';
import { type rollNativeSessionTransport } from './rollNativeSessionTransport';

/**
 * What the Web Audio transport is doing while this session starts.
 *
 * Both kinds answer one question, and the roll is aimed by the answer: when did
 * Web Audio stand at {@link StartNativeLiveGraphSessionInput.positionSeconds}
 * on the audio context clock — the clock the scheduler integrates to advance
 * the playhead. `rolling` answers it up front, because it was already sounding
 * before it asked. `held` answers it late, because the answer does not exist
 * yet when the start is requested.
 *
 * `held` says the caller is holding the Web Audio transport start for this
 * session's answer. While the hold stands, `webAudioRollingSince` returns
 * `null`: nothing has sounded, so the engine rolls at `positionSeconds` with no
 * locate and the material standing there is this session's to deliver. A caller
 * that gives the hold up — `createNativeSessionHold` does when
 * its cap fires on a start slower than the cap — starts Web Audio at
 * `positionSeconds` and the reader then returns the context instant it did so,
 * from which the roll projects exactly as a `rolling` one does. Without that,
 * the engine would roll at the parked position while Web Audio had been rolling
 * for the rest of the cap, and it would stay that far behind for the whole play.
 *
 * `rolling` says Web Audio has been rolling since `positionSeconds` was read,
 * at `anchoredAtContextSeconds`. The roll is projected to where Web Audio has
 * reached by the time it is sent ({@link projectRollPosition}) and locates
 * there, because the listener is already past the position the start was asked
 * for.
 *
 * A required union rather than an optional anchor: which of the two a caller is
 * has to be a stated decision, never a forgotten one. An absent anchor would
 * silently pick `held` for whoever left it out, and the caller most likely to
 * leave it out is the mid-play re-arm — the one caller whose transport has been
 * rolling for seconds before it asks.
 */
export type NativeSessionTransport = Parameters<typeof rollNativeSessionTransport>[0]['transport'];

export type StartNativeLiveGraphSessionInput = Readonly<{
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    /** Where playback begins, on the engine's clock. */
    positionSeconds: number;
    /**
     * Whether the Web Audio transport is waiting for this session or already
     * rolling past it. See {@link NativeSessionTransport}.
     */
    transport: NativeSessionTransport;
    /**
     * The arrangement's tempo map, meter map and loop region, already projected
     * into engine coordinates.
     *
     * Passed in rather than read here because the arrangement owns them: this
     * module owns the shape the engine reads, not what the timeline says.
     */
    transportMaps: EngineTransportMaps;
    /**
     * The frame grid this session's programme is placed on.
     *
     * Passed in for the same reason `transportMaps` is: the clock belongs to
     * whoever owns the transport, and every beat in the batch is rounded onto
     * this grid (`projectPpqEndpoints`). A session projected on one rate and an
     * export bounced on another place the same clip on the same sample only
     * when both are told which grid to use.
     */
    sampleRate: number;
    /**
     * Whether this session's engine may reach the speakers.
     *
     * Absent means `audible`: the transport asks for nothing here. An explicit
     * `shadowed` is for a caller that wants the engine to hold this session's
     * material without sounding any of it.
     */
    monitor?: LiveGraphMonitorMode;
}> &
    HostedEffectActivations;

export type NativeLiveGraphSessionResult =
    | Readonly<{ outcome: 'started'; runtimeRevision: number; reports: readonly AudioGraphStripReport[] }>
    | Readonly<{ outcome: 'declined'; reason: string }>;
