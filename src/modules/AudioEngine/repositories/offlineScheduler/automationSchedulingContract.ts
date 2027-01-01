import { type PanLawDb } from '#/utils/audioLevelLaw';

import { type AutomationLane } from '../../models/AutomationViewTypes';
import { type AudioDeviceStrategy } from '../deviceStrategy/AudioDeviceStrategy';

import { type OfflineModulatorPlan } from './automationModulation';
import { type ScheduleCall } from './makeOfflineFrameScheduler';

export type AutomationTempoChange = {
    beat: number;
    tempo: number;
};

export type ScheduleTrackAutomationDeviceEntry = {
    deviceId: string;
    deviceType: string;
    strategy: Pick<AudioDeviceStrategy, 'resolveOfflineAutomation'>;
    /**
     * Whether this device's strip prints. Carried from the chain entry rather
     * than re-derived here, because re-deriving reachability would be a second
     * source of truth for the question `buildDeviceChain` already answered.
     */
    contributesAudio: boolean;
};

/**
 * The two parts of the device-parameter contract the live apply path enforces,
 * handed in by the calling render use case.
 *
 * Both live in `Arrangement`'s `DeviceParameterLaw`, which this repository may
 * not import (a repository must not reach into another module's business
 * contracts). Passing them in is what stops the offline path re-deciding the
 * question — the divergence being closed here is precisely that it used to have
 * no answer at all, so a lane the monitor refused to run still rendered into the
 * bounce, and a lane that overshot its declared range rendered past the value
 * the monitor clamped it to.
 */
export type OfflineDeviceAutomationLaw = {
    /**
     * `applyAutomation`'s `deviceAcceptsAutomationParameter`: the device carries
     * this key in `parameterValues` **and** the descriptor declares it
     * automatable. Resolution has to run on the same predicate live runs on, or
     * a legacy bare lane can resolve to a different device offline.
     */
    acceptsAutomation: (input: { deviceId: string; deviceType: string; parameterId: string }) => boolean;
    /**
     * `clampDeviceParameterValue`: the declared range, applied to every write.
     *
     * The device is named as well as its type because a hosted plugin's range
     * is published by the *instance*: every external plugin device spells one
     * device type, so a law given only the type could not tell two plugins on
     * one strip apart and would hold both to whichever it resolved first.
     */
    clampValue: (input: { deviceId: string; deviceType: string; paramId: string; value: number }) => number;
    /**
     * `quantiseDeviceParameterValue`: the declared *type*, applied to the value
     * that is emitted — never to the value the slew feeds itself.
     *
     * Live splits these two deliberately (`applyAutomation`: `slewStep` → clamp →
     * `laneSlew.set(smoothed)` → quantise → `updateDeviceParam`). Rounding inside
     * the recurrence would dead-zone it: at α = 0.4, `slewStep(5, 6)` is 5.4,
     * which rounds back to 5 for ever, so a ride to index 6 stalls at 5. Offline
     * has to make the same split, or a lane on an `int` parameter renders the
     * filter state — 14.4, 13.44, 12.864 for a value the monitor delivers as
     * 14, 13, 12.
     */
    quantiseValue: (input: { deviceId: string; deviceType: string; paramId: string; value: number }) => number;
};

export type ScheduleTrackAutomationInput = {
    lanes: AutomationLane[];
    trackId: string;
    /**
     * Structural on purpose — `.gain`/`.pan` is the whole of what this
     * scheduler reads off the two nodes, and stating only that is what lets
     * the native export path (#2225) hand in a recording `AudioParam` and
     * receive the same compiled writes the Web Audio path receives, instead of
     * keeping a second copy of the lane laws. A real `GainNode` and
     * `StereoPannerNode` satisfy these unchanged.
     */
    trackGainNode: { gain: AudioParam };
    trackPanNode: { pan: AudioParam };
    trackPanLawGain?: { gain: AudioParam };
    panLawDb?: PanLawDb;
    /** App-owned graph bindings keyed by the persisted `send:<busId>` target. */
    sendAutomationParams?: ReadonlyMap<string, AudioParam>;
    deviceEntries: ScheduleTrackAutomationDeviceEntry[];
    durationSeconds: number;
    changes: AutomationTempoChange[];
    /**
     * Seconds between live slew ticks — `scheduleGrainMs / 1000`, read off the
     * same transport state `startPlayheadScheduler` reads. Required, and with no
     * default on purpose: a default is a second source of truth that agrees with
     * the monitor only at the shipping grain.
     */
    slewTickSeconds: number;
    deviceParameterLaw: OfflineDeviceAutomationLaw;
    /**
     * The offline render's frame scheduler for this context, threaded down by
     * the render root. `makeOfflineFrameScheduler` returns the context's single
     * shared instance, so a Faust device's note calls and these writes ride the
     * same suspend per frame no matter which caller asks.
     *
     * A frame-addressed lane (see `OfflineAutomationBinding`'s `curveWrite`
     * kind) has no `AudioParam`, so its writes land on this. Optional because
     * the recording projection runs the same lane laws with no context of its
     * own — and a curve-addressed lane reached there fails closed rather than
     * being dropped, because a projector that cannot carry it must not report
     * the lane as converted.
     */
    scheduleFrame?: ScheduleCall;
    regionStartSeconds?: number;
    /**
     * The beat-to-seconds projection every lane's points ride. Required: the
     * calling render use case hands over the one tempo-map integrator (ramps
     * included), because this repository must not carry a tempo integrator of
     * its own that could drift from live playback.
     */
    projectBeatToSeconds: (beat: number) => number;
    /** Project beat at region-relative render seconds, required only for resolved modulator bindings. */
    projectSecondsToBeat?: (seconds: number) => number;
    sampleRate?: number;
    compensationDelaySec?: number;
    /**
     * Frame clamp horizon (in seconds) for `segments`-bound streams and their
     * clip window bounds. Defaults to `durationSeconds` so offline renders clamp
     * shifted segments to the bounced file; live loop projection extends it by
     * `compensationDelaySec` so delayed overhang writes keep their shifted frames
     * for the seam fold instead of collapsing onto `durationSeconds`.
     */
    segmentFrameHorizonSeconds?: number;
    clipBoundsById?: Map<string, { startBeat: number; endBeat: number }>;
    /**
     * The track's VCA group master as a plain multiplier (`1` outside a group).
     * Resolved by the calling render use case and passed in, because this
     * repository must not reach into Arrangement's VCA read model itself.
     */
    vcaMultiplier?: number;
    /**
     * The project beat the render region starts at (0 for a full-timeline
     * render). Modulator curves are functions of the project beat, so their
     * samples must anchor where the region anchors — the same anchor the
     * lane compiles' `regionStartSeconds` gives the lane curves.
     */
    regionStartBeat?: number;
    /**
     * Every modulator mapping resolved against this track's devices, from
     * `buildOfflineModulatorPlans`. The composed base+delta schedule replaces
     * a lane's plain schedule on the same parameter (live's modulation write
     * lands after automation's in the same tick and carries the base with it),
     * and parameters no lane drives get their schedule from the persisted
     * base alone.
     */
    modulatorPlans?: readonly OfflineModulatorPlan[];
    /**
     * Automation's `getAutomationLaneCeiling`: the ceiling a lane really has,
     * which is not always the scalar it stores. A track gain lane written
     * before the fader gained its `+6 dB` of headroom still records
     * `maxValue: 1`.
     *
     * Handed in for the same reason `deviceParameterLaw` and `vcaMultiplier`
     * are — this repository may not reach into another module's business
     * contracts, and the failure being closed is precisely that the offline
     * path had no answer of its own, so it printed a level the monitor never
     * played. Required, with no default: a default here would be a second
     * source of truth that agrees with the monitor only until the law moves.
     */
    resolveLaneCeiling: (lane: Pick<AutomationLane, 'parameterId' | 'minValue' | 'maxValue' | 'clipId'>) => number;
    /**
     * Reports every (device, parameter) group whose lanes did not all fit one
     * merged schedule — called once per group, only when
     * `mergeAutomationSegmentStreams` withheld at least one lane, naming
     * every withheld lane id. The group still applies its merged stream (see
     * the scheduling entry's apply phase); this is for a caller that must not
     * silently lose a withheld lane's writes (the live producer, the native
     * export) and
     * decides on its own what to do about it. Optional: the Web Audio export
     * path has no per-lane fallback of its own to report through, and passes
     * none.
     */
    onWithheldDeviceLanes?: (clash: { deviceId: string; parameterId: string; laneIds: readonly string[] }) => void;
};
