import { type AppAction } from '#/utils/handlerContract';
import { type DevicePatchTransitionMetadata } from '#/utils/resolveDevicePatchTransition';

import { type DevicePatchState, type DevicePatchStateFieldScope } from './DevicePatchState';
import { type DeviceSnapshot } from './DeviceSnapshot';
import { type DeviceStateChunk } from './Track';

export type PlannedDeviceOwnerSource = {
    id: string;
    frozen?: boolean;
    devices: readonly DeviceSnapshot[];
};

/** A required owner operation, not an optional extension of the current AppAction payload. */
export type CapturedDevicePatchStep = {
    kind: 'patch';
    trackId: string;
    deviceId: string;
    expectedDeviceIds: readonly string[];
    expectedTrackFrozen: boolean;
    expectedDeviceType?: string;
    expected: DevicePatchState;
    after: DevicePatchState;
    preservedMetadata?: DevicePatchTransitionMetadata<DeviceStateChunk>;
    /** Only these `deviceState.data` fields are owned; siblings validate and carry independently. */
    deviceStateDataKeys?: DevicePatchStateFieldScope;
};

export type PlannedDeviceWriteStep =
    | CapturedDevicePatchStep
    | { kind: 'restore-owner'; source: PlannedDeviceOwnerSource }
    | { kind: 'command'; action: AppAction };

export type PlannedDevicePresence =
    | { kind: 'absent-track'; trackId: string; deviceId: string }
    | { kind: 'absent-device'; trackId: string; deviceId: string; deviceIds: readonly string[]; frozen: boolean }
    | {
          kind: 'device';
          trackId: string;
          deviceId: string;
          deviceIds: readonly string[];
          frozen: boolean;
          deviceType: string;
          state: DevicePatchState;
      };

/** Values for publication proof; live project/incarnation evidence is captured separately. */
export type PlannedDeviceWrite =
    | { status: 'ready'; source: PlannedDevicePresence; prefix: PlannedDevicePresence; terminal: PlannedDevicePresence }
    | { status: 'conflict' | 'unsupported'; reason: string };
