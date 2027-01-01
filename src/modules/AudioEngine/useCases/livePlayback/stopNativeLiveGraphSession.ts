/**
 * Tell the live native engine playback stopped (#3066, D3.c.4a).
 *
 * A no-op when no session ever started, which is the ordinary case in a browser
 * build and on any desktop run whose start declined. The engine itself is left
 * running: it is process-wide and hosts the plugin runtimes, so stopping it on
 * a transport stop would retire instances the transport never owned.
 *
 * The topology is deliberately not torn down either. A stop is not a project
 * close, and a graph left standing is what the engine holds while the plugin
 * runtimes on it stay loaded. The next start replaces it whole, so nothing here
 * has to know what changed while the transport was stopped.
 *
 * A stopped transport plays no timeline, so release the Web Audio carrier
 * gates before parking unless the native graph carries a live input. Live
 * input can sound while parked. Wait until the callback disables that input
 * before reopening the Web Audio gates.
 */

import {
    captureNativeClapAuxReturnRecordingRelease,
    nativeClapAuxReturnStatusStore,
} from '../../stores/nativeClapAuxReturnStatusStore';

import { abandonNativeLiveGraphSession } from './abandonNativeLiveGraphSession';
import { claimCarriedStrips } from './claimCarriedStrips';
import { clearNativeChains } from './clearNativeChains';
import { describeEngineNotRenderingRefusal } from './describeEngineNotRenderingRefusal';
import { disarmNativeLiveAutomationWriter } from './disarmNativeLiveAutomationWriter';
import { disarmNativeLiveMidiWriter } from './disarmNativeLiveMidiWriter';
import { isEngineNotRenderingRefusal } from './engineNotRenderingRefusal';
import { invalidateNativeAuditionMonitoring } from './invalidateNativeAuditionMonitoring';
import { invalidateSavedClapDetectorStart } from './invalidateSavedClapDetectorStart';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { stopNativeEnginePlayheadFeed } from './stopNativeEnginePlayheadFeed';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

export type StopNativeLiveGraphSessionInput = Readonly<{
    /** Where the playhead came to rest, on the engine's clock. */
    positionSeconds: number;
}>;

export type StopNativeLiveGraphSessionResult =
    Readonly<{ outcome: 'stopped' }> | Readonly<{ outcome: 'declined'; reason: string }>;

export function stopNativeLiveGraphSession(
    input: StopNativeLiveGraphSessionInput
): Promise<StopNativeLiveGraphSessionResult> {
    invalidateNativeAuditionMonitoring();
    invalidateSavedClapDetectorStart();
    return queueOnNativeLiveGraphSession(async (): Promise<StopNativeLiveGraphSessionResult> => {
        const monitorTrackIds = nativeLiveGraphSession.inputMonitorTrackIds;
        if (monitorTrackIds.length === 0) {
            claimCarriedStrips(new Set());
        }
        // The stop is what ends a play, so the next one gets its own automatic
        // re-arm (#3960); a start must never hand this guard back. The epoch
        // bump is what invalidates a claim taken before this stop, so a reload
        // still in flight can never start a session for the play that follows.
        nativeLiveGraphSession.rearmClaimed = false;
        nativeLiveGraphSession.rearmEpoch += 1;
        // Stopped before the command, and whatever the command answers: the
        // feed exists to draw a rolling playhead, and one that keeps polling a
        // transport nobody is watching only burns bridge round trips.
        stopNativeEnginePlayheadFeed();
        // Disarmed for the same reason and at the same moment: a pass whose
        // transport is stopping has nothing left to write. What the engine
        // already holds is the engine's own to resolve — the park applies
        // `hold_automation`, which freezes every mixer parameter where it
        // stands rather than letting a ramp keep gliding past the stop.
        disarmNativeLiveAutomationWriter();
        // And the note pass with it. Nothing is sent to empty the stores: the
        // engine releases every sounding note on the stop itself
        // (`release_sounding_notes`), and the next play's arm clears each store
        // whole before it fills it.
        disarmNativeLiveMidiWriter();
        const backend = nativeLiveGraphSession.backend;
        if (!backend) {
            return { outcome: 'declined', reason: 'no live native graph session' };
        }
        const releaseClapRecording = captureNativeClapAuxReturnRecordingRelease();
        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'set-transport', playing: false, positionSeconds: input.positionSeconds },
                ...monitorTrackIds.map((trackId) => ({
                    kind: 'set-track-input-monitoring' as const,
                    trackId,
                    enabled: false,
                })),
            ],
        });
        reportAttachedPlugins(result);
        if (result.application !== 'applied') {
            // The session stays: a refused stop means the engine did not take
            // the command, not that the graph it holds went away, and dropping
            // the handle would strand a still-playing engine with no way to
            // reach it. A refusal saying the engine no longer renders is the
            // one exception — the graph a kept handle would strand is one
            // nothing renders any more, so dropping it strands nothing.
            if (isEngineNotRenderingRefusal(result.reason)) {
                // Described, not raw: the notice this puts in front of a
                // musician has no business showing the machine prefix
                // `isEngineNotRenderingRefusal` matched on.
                abandonNativeLiveGraphSession(describeEngineNotRenderingRefusal(result.reason));
            }
            return { outcome: 'declined', reason: result.reason };
        }
        if (
            (releaseClapRecording ||
                Object.values(nativeClapAuxReturnStatusStore.value ?? {}).some((status) => status?.admission)) &&
            !(await waitForNativeMonitorFence(
                result,
                () => nativeLiveGraphSession.backend === backend,
                (position) => !position.playing
            ))
        ) {
            return { outcome: 'declined', reason: 'The native transport stop was not witnessed' };
        }
        if (monitorTrackIds.length > 0) {
            const witnessed = await waitForNativeMonitorFence(
                result,
                () => nativeLiveGraphSession.backend === backend,
                (position) => !position.playing
            );
            if (!witnessed) {
                return { outcome: 'declined', reason: 'The native input monitor stop was not witnessed' };
            }
            nativeLiveGraphSession.inputMonitorTrackIds = [];
            claimCarriedStrips(new Set());
        }
        // Cleared only once the park actually applied. A refused stop leaves a
        // still-rolling engine, and recording it as parked would be a claim
        // about the engine that the engine never made.
        nativeLiveGraphSession.rolling = false;
        releaseClapRecording?.();
        // Forgotten with the roll it described. Nothing edits a parked chain —
        // the next play replaces the whole topology and records its own reports
        // — so a record kept past the stop could only outlive its truth.
        clearNativeChains();
        return { outcome: 'stopped' };
    });
}
