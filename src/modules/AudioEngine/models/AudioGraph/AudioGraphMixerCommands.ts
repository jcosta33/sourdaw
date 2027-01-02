import { type AudioGraphDevice, type AudioGraphDeviceChain } from './AudioGraphDeviceContract';
import {
    type AudioGraphParameterWrite,
    type AudioGraphRouteTarget,
    type AudioGraphSendTap,
    type AudioGraphStripId,
    type AudioGraphStripParameterTarget,
    type AudioGraphStripState,
} from './AudioGraphTargets';

export type AudioGraphCreateTrackStripCommand = Readonly<{
    kind: 'create-track-strip';
    trackId: AudioGraphStripId;
    /** Names the track in every device-failure message the chain build emits. */
    name: string;
    state: AudioGraphStripState;
    devices: AudioGraphDeviceChain;
    /**
     * Whether `state.muted` reaches the strip at all. A stem export renders a
     * muted track's content so it stays usable in another DAW; a mixdown bakes
     * the mute in.
     */
    honorMuted: boolean;
    /**
     * Whether anything this strip produces can reach the output. A strip built
     * only to keep the routing graph faithful, and never scheduled, contributes
     * silence by construction — so a device on it that cannot be built is not
     * worth refusing the whole render over.
     */
    contributesAudio: boolean;
    /**
     * Bypass the project-wide pan law on this strip (stays at −3 dB), used when
     * freezing a track with `keepLive` so pan law compensation is not baked
     * into the frozen buffer and applied a second time on live replay.
     */
    bypassPanLaw?: boolean;
}>;

/**
 * A bus strip: a summing input, its own device chain, and an output.
 *
 * Identical in kind to a track strip, matching the native timeline bus which
 * hosts its own device chain ahead of the bus fader (delivered in #2085). The
 * command is separate from {@link AudioGraphCreateTrackStripCommand} because
 * **creation** differs — a bus sums its inputs — not because a bus is addressed
 * differently afterwards.
 * Once built, a bus is reached by putting `busId` in the `trackId` of every
 * other command: one strip id space, stated as law in the contract header.
 */
export type AudioGraphCreateBusStripCommand = Readonly<{
    kind: 'create-bus-strip';
    busId: AudioGraphStripId;
    name: string;
    state: AudioGraphStripState;
    devices: AudioGraphDeviceChain;
    honorMuted: boolean;
    contributesAudio: boolean;
}>;

/**
 * Point a strip's output somewhere. `trackId` is a strip id, so this is also
 * how a bus's output is set — there is no `set-bus-output`.
 */
export type AudioGraphSetTrackOutputCommand = Readonly<{
    kind: 'set-track-output';
    trackId: AudioGraphStripId;
    target: AudioGraphRouteTarget;
}>;

export type AudioGraphSetTrackInputMonitoringCommand = Readonly<{
    kind: 'set-track-input-monitoring';
    trackId: AudioGraphStripId;
    enabled: boolean;
}>;

export type AudioGraphClapAuxReturnCommand =
    | Readonly<{
          kind: 'connect-clap-aux-return';
          sourceTrackId: string;
          busId: string;
          source: Readonly<{ deviceId: string; instanceId: string; portId: number; layoutWitness: string }>;
      }>
    | Readonly<{
          kind: 'disconnect-clap-aux-return';
          busId?: never;
          engineIncarnation?: never;
          connectedBatch?: never;
      }>
    | Readonly<{
          kind: 'disconnect-clap-aux-return';
          busId: string;
          engineIncarnation: string;
          connectedBatch?: never;
      }>
    | Readonly<{
          kind: 'disconnect-clap-aux-return';
          busId: string;
          engineIncarnation: string;
          connectedBatch: number;
      }>;

export type AudioGraphVst3AuxReturnCommand =
    | Readonly<{
          kind: 'connect-vst3-aux-return';
          sourceTrackId: string;
          busId: string;
          source: Readonly<{ deviceId: string; instanceId: string; portName: string; layoutWitness: string }>;
      }>
    | Readonly<{
          kind: 'disconnect-vst3-aux-return';
          busId?: never;
          engineIncarnation?: never;
          connectedBatch?: never;
      }>
    | Readonly<{
          kind: 'disconnect-vst3-aux-return';
          busId: string;
          engineIncarnation: string;
          connectedBatch?: never;
      }>
    | Readonly<{
          kind: 'disconnect-vst3-aux-return';
          busId: string;
          engineIncarnation: string;
          connectedBatch: number;
      }>;

export type AudioGraphConnectClapDetectorCommand = Readonly<{
    kind: 'connect-clap-detector';
    sourceStripId: AudioGraphStripId;
    sourceChannel: 'left' | 'right';
    target: Readonly<{
        deviceId: string;
        instanceId: string;
        engineIncarnation: string;
        portId: number;
        projectEndpoint: Readonly<{
            trackId: AudioGraphStripId;
            descriptorId: string;
            stoppedFence: number;
        }>;
    }>;
}>;

export type AudioGraphConnectVst3DetectorCommand = Readonly<{
    kind: 'connect-vst3-detector';
    sourceStripId: AudioGraphStripId;
    sourceChannel: 'left' | 'right';
    target: Readonly<{
        deviceId: string;
        instanceId: string;
        engineIncarnation: string;
        projectEndpoint: Readonly<{
            trackId: AudioGraphStripId;
            descriptorId: string;
            portName: string;
            stoppedFence: number;
        }>;
    }>;
}>;

export type AudioGraphSavedDetectorCommand =
    AudioGraphConnectClapDetectorCommand | AudioGraphConnectVst3DetectorCommand;

export type AudioGraphReleaseTrackInputCarrierCommand = Readonly<{
    kind: 'release-track-input-carrier';
    trackId: AudioGraphStripId;
}>;

export type AudioGraphAddSendCommand = Readonly<{
    kind: 'add-send';
    trackId: AudioGraphStripId;
    busId: AudioGraphStripId;
    tap: AudioGraphSendTap;
    /** Stored linear level, clamped to `[0, 1]` by the backend. */
    level: number;
    /** Whether solo send-audition currently gates this send off. */
    soloGated?: boolean;
}>;

export type AudioGraphRemoveSendCommand = Readonly<{
    kind: 'remove-send';
    trackId: AudioGraphStripId;
    busId: AudioGraphStripId;
}>;

/**
 * Splice a device into a chain at `index`, clamped to the chain's length.
 *
 * Separate from strip creation because a chain is edited while it plays, and
 * the position is the payload: the device itself is project truth the registry
 * builds, and `index` is the only thing a backend has to be told.
 */
export type AudioGraphInsertDeviceCommand = Readonly<{
    kind: 'insert-device';
    trackId: AudioGraphStripId;
    device: AudioGraphDevice;
    index: number;
}>;

export type AudioGraphRemoveDeviceCommand = Readonly<{
    kind: 'remove-device';
    trackId: AudioGraphStripId;
    deviceId: string;
}>;

/** Write a position on the strip. Any write shape is defined for these. */
export type AudioGraphWriteParameterCommand = Readonly<{
    kind: 'write-parameter';
    target: AudioGraphStripParameterTarget;
    write: AudioGraphParameterWrite;
}>;

/** Update the live registry fold before replaying this strip's raw fader in the same batch. */
export type AudioGraphSetStripVcaMultiplierCommand = Readonly<{
    kind: 'set-strip-vca-multiplier';
    trackId: AudioGraphStripId;
    multiplier: number;
}>;

export type AudioGraphCreateVcaTrackCommand = Readonly<{
    kind: 'create-vca-track';
    vcaId: string;
    name?: string;
    gain?: number;
    muted?: boolean;
    soloed?: boolean;
}>;

export type AudioGraphRemoveVcaTrackCommand = Readonly<{
    kind: 'remove-vca-track';
    vcaId: string;
}>;

export type AudioGraphSetVcaMultiplierCommand = Readonly<{
    kind: 'set-vca-multiplier';
    vcaId: string;
    multiplier: number;
}>;

export type AudioGraphSetVcaMuteCommand = Readonly<{
    kind: 'set-vca-mute';
    vcaId: string;
    muted: boolean;
}>;

export type AudioGraphSetVcaSoloCommand = Readonly<{
    kind: 'set-vca-solo';
    vcaId: string;
    soloed: boolean;
}>;

export type AudioGraphSetStripVcaAssignmentCommand = Readonly<{
    kind: 'set-strip-vca-assignment';
    trackId: AudioGraphStripId;
    vcaId: string | null;
}>;

export type AudioGraphSetStripSoloCommand = Readonly<{
    kind: 'set-strip-solo';
    trackId: AudioGraphStripId;
    soloed: boolean;
}>;

export type AudioGraphSetStripSoloSafeCommand = Readonly<{
    kind: 'set-strip-solo-safe';
    trackId: AudioGraphStripId;
    soloSafe: boolean;
}>;
