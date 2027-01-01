import { type PanLawDb } from '#/utils/audioLevelLaw';

import { type EngineTransportMaps } from '../EngineTransportMaps';

/**
 * Where the playhead is and whether it is moving.
 *
 * A backend whose transport is fixed for the lifetime of the render — an
 * offline bounce is one — refuses this rather than accepting it and doing
 * nothing, so a caller that assumed it could seek finds out.
 */
export type AudioGraphSetTransportCommand = Readonly<{
    kind: 'set-transport';
    playing: boolean;
    /** Absolute position on the backend's clock. */
    positionSeconds: number;
    /**
     * Whether this write is also a locate. Absent means it is.
     *
     * A locate is destructive: the backend seeks, and a seek drops every mixer
     * write already queued at or past the frame it lands on. A strip states its
     * fader, its pan and each send level as writes at frame 0, so a transport
     * write that locates to the session head *after* those strips were built
     * erases the mix they declared — which is what a second batch that only
     * needs to start playback would otherwise do.
     *
     * `false` says "roll from where you already stand". The position still
     * travels and must still be truthful, because the backend reports it; only
     * the seek is withheld.
     */
    locate?: boolean;
}>;

/**
 * Shadow the backend's monitor: keep rendering, contribute nothing to the
 * output a listener hears.
 *
 * A session mode, deliberately not the master fader. The master fader is
 * project truth that a save and a bounce both read; this says only whether
 * *this* backend's audio is currently allowed to reach the speakers, so a
 * second engine can hold a live programme — rendering it block-accurately,
 * advancing its own playhead, walking its own loop seams — while another one
 * remains the audible path. Lifting it is the cutover.
 *
 * Silence means true zeros at the output, not a small gain, so a leak is
 * something a test can assert the absence of exactly. The change lands at the
 * next block boundary with no ramp, which makes a cutover from a non-zero
 * programme a step; a backend that wants to declick it owns that.
 *
 * A backend with no monitor to shadow — an offline render is one — refuses
 * this rather than accepting it and doing nothing.
 */
export type AudioGraphSetMonitorShadowCommand = Readonly<{
    kind: 'set-monitor-shadow';
    shadowed: boolean;
}>;

/**
 * Where the master fader stands, as a linear amplitude on the same scale a
 * strip's `gain` uses — `1` is unity and the ceiling is the fader's headroom,
 * not unity.
 *
 * Session-level, like the monitor gate above and unlike everything else in
 * this union: it addresses no strip, so it appears in no
 * {@link AudioGraphStripReport}, and it is deliberately not a
 * {@link AudioGraphStripParameterTarget}. A fader is a gesture, and a gesture
 * has no timeline coordinate: where the hand left it is true at every position,
 * including one the transport reaches by seeking or by wrapping a loop. So this
 * is a target the backend approaches from wherever its fader currently stands,
 * never a change stamped at a frame — which also means no ordering against a
 * locate, and no queue for a drag to overrun.
 *
 * A backend that applies the master level from the project rather than from a
 * live gesture — an offline render is one — refuses this rather than accepting
 * it and doing nothing.
 */
export type AudioGraphSetMasterGainCommand = Readonly<{
    kind: 'set-master-gain';
    gain: number;
}>;

/**
 * Project-wide pan law (`0`, `-3`, `-4.5`, or `-6` dB), applied across tracks
 * and buses. `smoothed: true` glides live switches with a 5 ms time constant;
 * `smoothed: false` or omitted snaps immediately on topology init and offline
 * render.
 */
export type AudioGraphSetPanLawCommand = Readonly<{
    kind: 'set-pan-law';
    panLawDb: PanLawDb;
    smoothed?: boolean;
}>;

/**
 * Replace the live engine's tempo map, time-signature map, and loop region
 * inside the same fenced batch as clip and MIDI replacement (#7741).
 * Live-only: offline backends refuse this command.
 */
export type AudioGraphSetTransportMapsCommand = Readonly<{
    kind: 'set-transport-maps';
    maps: EngineTransportMaps;
    phaseContinuity?: Readonly<{
        previousLoopRegion: NonNullable<EngineTransportMaps['loopRegion']>;
        engineIncarnation: string;
        recoveryFence?: number;
    }>;
}>;
