/**
 * Replace the transport maps a live native session is following (#3105,
 * D3.c.4a).
 *
 * The loop region is why this exists, and it is not addressable on its own from
 * here. The graph batch's `set-transport` owns playing and position and nothing
 * else — the transport ownership law in
 * `crates/sourdaw-native/src/commands/graph.rs` — so the region has no command
 * in that batch at all. Its only route is `engine_transport_set_maps`, which
 * emits `SetTransportMaps` and `SetLoopRegion` together in one
 * `send_graph_batch` (`crates/sourdaw-native/src/commands/engine_transport.rs`).
 * A loop edit therefore re-installs the whole pair, and the tempo and meter
 * halves of it are simply re-stated at the values they already held.
 *
 * That is affordable exactly where it has to be. Both maps are built on the
 * control thread, and the audio thread only swaps the box in: the one it
 * displaces leaves over the retirement channel rather than being freed there
 * (`GraphCommand::SetTransportMaps` in `crates/daw-engine/src/scheduler.rs`),
 * and `SetLoopRegion` is a plain copy into a field. Nothing about re-installing
 * allocates or frees on the audio thread.
 *
 * ── It carries no playing state ───────────────────────────────────────────
 *
 * Nothing here asserts whether the engine is rolling, and that is what makes it
 * safe to send to a session `startNativeLiveGraphSession` deliberately parked
 * because its maps declined. That park exists to keep the *previous* take's
 * tempo map and loop seam unreachable, and this write is precisely what
 * replaces that stale pair — so a parked engine gains correct maps and stays
 * parked, while a rolling one keeps rolling under the region the musician just
 * set. Locating the transport is a different gesture with a different command.
 *
 * ── Ordering ──────────────────────────────────────────────────────────────
 *
 * Queued on the session chain, like every other command that shares this
 * engine. The chain is what orders a maps write against a start's own install
 * and against the next loop edit: a burst of edits must leave the engine
 * holding the last one *issued*, not the last one whose round trip happened to
 * resolve.
 */

import { type EngineLoopRegion, type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';
import { setEngineTransportMaps } from '../../repositories/engineTransport/setEngineTransportMaps';

import { nativeEnginePlayheadFeed } from './nativeEnginePlayheadFeedState';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import { rearmNativeLiveAutomationWriterInPlace } from './rearmNativeLiveAutomationWriterInPlace';
import { rearmNativeLiveMidiWriterInPlace } from './rearmNativeLiveMidiWriterInPlace';
import { replaceNativeLiveClipProgramme } from './replaceNativeLiveClipProgramme';

export type UpdateNativeLiveGraphSessionTransportMapsInput = Readonly<{
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    /**
     * The arrangement's tempo map, meter map and loop region, already projected
     * into engine coordinates — the same shape a session start carries, and
     * produced by the same projection, so the two cannot disagree about where a
     * beat falls.
     */
    transportMaps: EngineTransportMaps;
}>;

export type UpdateNativeLiveGraphSessionTransportMapsResult =
    Readonly<{ outcome: 'updated'; admittedBatch?: number }> | Readonly<{ outcome: 'declined'; reason: string }>;

function sameLoopRegion(left: EngineLoopRegion | null, right: EngineLoopRegion | null): boolean {
    if (!left || !right) {
        return left === right;
    }
    return (
        left.enabled === right.enabled &&
        left.startSeconds === right.startSeconds &&
        left.endSeconds === right.endSeconds
    );
}

function invalidateFlatClock(owner: object): void {
    const session = nativeLiveGraphSession;
    const source = session.clipProgrammeSource;
    if (session.backend === owner && source && source.flatTempoBpm !== null) {
        session.clipProgrammeSource = { ...source, flatTempoBpm: null };
    }
}

function matchesFlatClock(maps: EngineTransportMaps, tempo: number): boolean {
    return maps.tempo.length === 1 && maps.tempo[0]?.startSeconds === 0 && maps.tempo[0].beatsPerMinute === tempo;
}

function prepareClockForMaps(owner: object, maps: EngineTransportMaps): boolean {
    const source = nativeLiveGraphSession.clipProgrammeSource;
    const loopChanged = !sameLoopRegion(maps.loopRegion, nativeLiveGraphSession.loopRegion);
    // A failed IPC may still have changed the engine clock; a differing
    // attempt therefore ends this play's flat-clock proof before the await.
    if (source && source.flatTempoBpm !== null && !matchesFlatClock(maps, source.flatTempoBpm)) {
        invalidateFlatClock(owner);
    }
    return loopChanged;
}

function invalidateChangedLoop(owner: object, changed: boolean): void {
    if (changed) {
        invalidateFlatClock(owner);
    }
}

async function rearmChangedLoop(input: {
    owner: object;
    region: EngineLoopRegion | null;
    loopEnabled: boolean;
    admittedBatch: number;
}): Promise<void> {
    try {
        rearmNativeLiveAutomationWriterInPlace({
            provenAfterBatch: input.admittedBatch,
            positionSeconds: nativeEnginePlayheadFeed.reading?.positionSeconds,
        });
        await rearmNativeLiveMidiWriterInPlace({ positionSeconds: nativeEnginePlayheadFeed.reading?.positionSeconds });
        const replaced = await replaceNativeLiveClipProgramme(input.loopEnabled ? input.region : null);
        if (!replaced) {
            invalidateFlatClock(input.owner);
        }
    } catch (error) {
        invalidateFlatClock(input.owner);
        throw error;
    }
}

export function updateNativeLiveGraphSessionTransportMaps(
    input: UpdateNativeLiveGraphSessionTransportMapsInput
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    return queueOnNativeLiveGraphSession(async (): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> => {
        if (!nativeLiveGraphSession.backend) {
            return { outcome: 'declined', reason: 'no live native graph session' };
        }
        const owner = nativeLiveGraphSession.backend;
        const loopChanged = prepareClockForMaps(owner, input.transportMaps);
        const captureMutation = nativeRecordingCaptureClockState.beginMutation('maps', input.recordingOwner);
        let maps: Awaited<ReturnType<typeof setEngineTransportMaps>>;
        try {
            maps = await setEngineTransportMaps(input.transportMaps);
        } catch (error) {
            invalidateChangedLoop(owner, loopChanged);
            nativeRecordingCaptureClockState.settleMutation(captureMutation, 'unknown');
            throw error;
        }
        if (maps.outcome === 'declined') {
            invalidateChangedLoop(owner, loopChanged);
            nativeRecordingCaptureClockState.settleMutation(captureMutation, 'rejected');
            // A declined result leaves the topology and handle untouched;
            // the clock witness is conservative when IPC was ambiguous.
            return { outcome: 'declined', reason: maps.reason };
        }
        const region = input.transportMaps.loopRegion;
        const regionChanged =
            maps.applied.loopEnabled !== nativeLiveGraphSession.loopEnabled ||
            !sameLoopRegion(region, nativeLiveGraphSession.loopRegion);
        nativeLiveGraphSession.loopRegion = region;
        nativeLiveGraphSession.loopEnabled = maps.applied.loopEnabled;
        if (nativeRecordingCaptureClockState.settleMutation(captureMutation, 'applied')) {
            nativeRecordingCaptureClockState.retainAdmission(
                input.recordingGeometry && { ...input.recordingGeometry, isLooping: maps.applied.loopEnabled },
                maps.applied.admittedBatch,
                false,
                captureMutation
            );
        }

        if (regionChanged) {
            await rearmChangedLoop({
                owner,
                region,
                loopEnabled: maps.applied.loopEnabled,
                admittedBatch: maps.applied.admittedBatch,
            });
        }
        if (input.recordingGeometry) {
            return { outcome: 'updated', admittedBatch: maps.applied.admittedBatch };
        }
        return { outcome: 'updated' };
    });
}
