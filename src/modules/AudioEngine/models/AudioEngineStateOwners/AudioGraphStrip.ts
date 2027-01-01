import type { BuiltinDeviceNode, MidiFxNode } from './AudioDeviceNode';

export type TrackChannelStrip = {
    trackId: string;
    /** Pre-fader send tap, and the solo-in-place gate (FX-8): closing this node
     *  stops the track feeding sends, buses and sidechain keys alike, which the
     *  downstream `postFaderGain` mute deliberately does not. */
    preFaderTap: GainNode;
    /** The track's generic input node, where clips and synths route audio BEFORE effects. */
    gainNode: GainNode;
    /** The actual track volume fader (post-inserts). */
    faderNode: GainNode;
    /** Dedicated post-fader VCA gain stage; sits after `faderNode` and before `postFaderGain` so pre-fader sends stay invariant. */
    vcaGainNode: GainNode;
    /** Post-device mute node — sits after all devices, before pan. The track's
     *  own mute targets this; solo-in-place targets `preFaderTap` instead. */
    postFaderGain: GainNode;
    panNode: StereoPannerNode;
    /** Post-pan compensation gain stage implementing the project-wide pan law relative to −3 dB. */
    panLawGain: GainNode;
    meterNode: AudioWorkletNode | null;
    analyserNode: AnalyserNode;
    /** Output gate on the strip's destination edge. Open (1) unless the native
     *  engine carries this track audibly or a send-fed return solo mutes its
     *  direct output so only its send feeds remain audible. */
    carrierGate: GainNode;
    /** Native-carrier gate on the post-fader send tap, kept separate from
     *  `carrierGate` so send-fed return solo can mute direct output without
     *  silencing post-fader sends. */
    postFaderSendGate: GainNode;
    /** Native-carrier gate on the pre-fader send tap, closed alongside
     *  `postFaderSendGate` so a carried track stops feeding cue and return buses too. */
    preFaderSendGate: GainNode;
    muted: boolean;
    /** The native engine sounds this track, so Web Audio must render it without
     *  letting it out. Held apart from `muted` and `soloGated`: it is neither a
     *  user mute nor a solo decision, and releasing it must not clear either. */
    nativeCarried: boolean;
    /** True while send-fed return solo mutes this feeder's direct output edge
     *  (`carrierGate`) without gating its upstream send taps. */
    directOutputMuted: boolean;
    /** FX-8: silenced because solo is engaged elsewhere, not because the user
     *  muted this track. Tracked apart from `muted` so releasing solo cannot
     *  clear a real mute. */
    soloGated: boolean;
    soloed: boolean;
    deviceNodes: BuiltinDeviceNode[];
    midiFxNodes: MidiFxNode[];
    meterBuffer: Float32Array;
    outputId?: string;
};

export type BusStrip = {
    busId: string;
    gainNode: GainNode;
    analyserNode: AnalyserNode;
    meterBuffer: Float32Array;
};

export type SendNode = {
    sourceTrackId: string;
    busId: string;
    gainNode: GainNode;
    sourceNode: AudioNode;
    preFader: boolean;
    /** Clamped logical send level (0..1), retained while `soloGated` holds gain at 0. */
    level: number;
    /** True while send-audition solo holds this send silent outside the feeder subgraph. */
    soloGated: boolean;
};

export type TrackSoloGateOptions = Readonly<{
    directOutputMuted?: boolean;
    allowedSendBusIds?: ReadonlySet<string> | null;
}>;
