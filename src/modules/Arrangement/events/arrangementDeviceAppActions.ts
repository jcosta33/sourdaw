import { type AutomationRecordingPolicy } from '#/modules/Automation/events';
import { type DeviceParameterValueUnit } from '#/utils/deviceParameterValueUnit';
import { type DeviceOwnerIncarnation } from '#/utils/handlerContract';

import { type DeviceSnapshot } from '../models/DeviceSnapshot';

import { type DeviceStateChunkSnapshot } from './arrangementDeviceStateSnapshots';
import { type SidechainRouteSnapshot, type TrackKind } from './arrangementTrackSnapshots';

export type BatchRestoreDeviceSnapshot = {
    readonly trackId: string;
    readonly deviceId: string;
    readonly deviceIndex: number;
};

export type MidiFxTypeSnapshot = 'arp' | 'velocity' | 'probability';

export type MidiFxSnapshot = {
    readonly id: string;
    readonly name: string;
    readonly type: MidiFxTypeSnapshot;
    readonly bypassed: boolean;
    readonly parameterValues: Readonly<Record<string, number>>;
};

export type ArrangementDeviceAppAction =
    | {
          type: 'addMidiFx';
          payload: {
              trackId: string;
              fxType: MidiFxTypeSnapshot;
              name?: string;
              fxId?: string;
              expectedMidiFxIds?: readonly string[];
              restore?: {
                  readonly fx: MidiFxSnapshot;
                  readonly atIndex: number;
              };
          };
      }
    | {
          type: 'removeMidiFx';
          payload: {
              trackId: string;
              fxId: string;
              expectedMidiFxIds?: readonly string[];
              expectedFx?: MidiFxSnapshot;
          };
      }
    | {
          type: 'bypassMidiFx';
          payload: {
              trackId: string;
              fxId: string;
              bypassed: boolean;
              expectedBypassed?: boolean;
              expectedMidiFxIds?: readonly string[];
          };
      }
    | {
          type: 'updateMidiFxParam';
          payload: {
              trackId: string;
              fxId: string;
              paramId: string;
              value: number;
              deleteParameter?: boolean;
              expectedValue?: number;
              expectedValuePresent?: boolean;
              expectedMidiFxIds?: readonly string[];
          };
      }
    | {
          type: 'addDevice';
          payload: {
              trackId: string;
              deviceType: string;
              afterDeviceId?: string;
              deviceId?: string;
              expectedDeviceIds?: readonly string[];
              /** Internal AI replay guard. Provider payloads cannot set this field. */
              expectedFrozen?: boolean;
              /** Application-owned creation state, captured so redo does not revoice the device. */
              initialDeviceState?: DeviceStateChunkSnapshot;
              /** Captured by the application when creating a Bacteria device. */
              initialBacteriaLinearCrossoverRevision?: 2;
          };
      }
    | { type: 'bypassDevice'; payload: { deviceId: string; bypassed: boolean; expectedBypassed?: boolean } }
    | {
          type: 'removeDevice';
          payload: {
              deviceId: string;
              expectedTrackId?: string;
              expectedDeviceIds?: readonly string[];
              /** Internal AI replay guard. Provider payloads cannot set this field. */
              expectedFrozen?: boolean;
          };
      }
    | {
          /** Inverse of `removeDevice`; emitted only from the device handler's pre-execute snapshot. */
          type: 'restoreDevice';
          payload: {
              trackId: string;
              deviceSnapshot: DeviceSnapshot;
              deviceIndex: number;
              expectedDeviceIds?: readonly string[];
              expectedFrozen?: boolean;
              /** Raw owner retired by a locally recorded device removal. */
              removedOwner?: DeviceOwnerIncarnation;
              replacementOwner?: DeviceOwnerIncarnation;
              /** Internal grouped-history context for compositionally restoring sibling devices. */
              batchRestoreDevices?: readonly BatchRestoreDeviceSnapshot[];
              sidechainRouteSnapshots?: readonly SidechainRouteSnapshot[];
          };
      }
    | {
          /**
           * Application-compiled device-chain move. The provider and presentation layers
           * supply only device identities; the Arrangement compiler owns this exact
           * project/topology binding and the handler retains it for undo/redo.
           */
          type: 'reorderDevices';
          payload: {
              trackId: string;
              deviceId: string;
              targetIndex: number;
              expectedBefore: {
                  id: string;
                  kind: TrackKind;
                  devices: readonly {
                      id: string;
                      type: string;
                      externalInstanceId?: string;
                      parameterIds: readonly string[];
                  }[];
              };
              /** Present on the initial application-issued command; replay uses topology guards. */
              expectedProjectRevision?: string;
          };
      }
    | {
          type: 'setDeviceParameter';
          payload: {
              deviceId: string;
              paramId: string;
              value: number;
              /** Descriptor-backed native unit for model-authored parameter values. */
              valueUnit?: DeviceParameterValueUnit;
              expectedTrackId?: string;
              expectedDeviceType?: string;
              expectedDeviceIds?: readonly string[];
              expectedValue?: number;
              expectedValuePresent?: boolean;
              expectedTrackFrozen?: boolean;
              /** Internal replay flag: restore the parameter map to an absent property. */
              deleteParameter?: boolean;
              /**
               * Internal replay values for the parameters set along with this one (Gluten's
               * Amount sets Threshold and Ratio): what to write and what must be there now.
               * `null` is an absent property.
               */
              linkedValues?: Readonly<Record<string, Readonly<{ value: number | null; expectedValue: number | null }>>>;
              automationRecordingPolicy?: AutomationRecordingPolicy;
          };
      }
    | {
          type: 'setExternalPluginState';
          payload:
              | {
                    intent: 'capture';
                    deviceId: string;
                    stateChunk: string;
                    expectedInstanceId: string;
                    expectedStateChunk: string | null;
                    portableId?: string;
                }
              | { intent: 'replacement'; deviceId: string; stateChunk: string };
      }
    | {
          type: 'setDeviceState';
          payload: {
              deviceId: string;
              state: DeviceStateChunkSnapshot;
              precondition?: { trackId: string; version: number; before: DeviceStateChunkSnapshot | null };
          };
      }
    | {
          type: 'setSend';
          /**
           * Exactly one level form is stated. The decibel forms are resolved by the
           * handler against the live value; the store keeps a linear amplitude
           * whichever form asked. Two forms at once is a contradiction rather than a
           * preference, and none at all leaves nothing to write, so both are refused
           * by the handler and by the AiRuntime payload validator.
           */
          payload: {
              trackId: string;
              busId: string;
              /** Stored linear amplitude. Exactly one of `level`, `levelDb`, `deltaDb`. */
              level?: number;
              /** Absolute send level in decibels. */
              levelDb?: number;
              /** Change relative to the send's live level, in decibels. */
              deltaDb?: number;
              /** New tap point; omitted keeps the send's current one. */
              preFader?: boolean;
              expectedLevel?: number;
              expectedPreFader?: boolean;
          };
      }
    | {
          type: 'addSend';
          /**
           * Exactly one level form is stated. The decibel forms are resolved by the
           * handler against the live value; the store keeps a linear amplitude
           * whichever form asked. Two forms at once is a contradiction rather than a
           * preference, and none at all leaves nothing to write, so both are refused
           * by the handler and by the AiRuntime payload validator.
           */
          payload: {
              trackId: string;
              busId: string;
              /** Stored linear amplitude. Exactly one of `level`, `levelDb`, `deltaDb`. */
              level?: number;
              /** Absolute send level in decibels. */
              levelDb?: number;
              /** Change relative to unity, in decibels: the send does not exist yet. */
              deltaDb?: number;
              preFader?: boolean;
              expectedAbsent?: true;
          };
      }
    | {
          type: 'removeSend';
          payload: { trackId: string; busId: string; expectedLevel?: number; expectedPreFader?: boolean };
      }
    | { type: 'loadExternalPlugin'; payload: { pluginId: string; trackId?: string } }
    | {
          type: 'addSidechainRoute';
          payload: {
              sourceTrackId: string;
              targetTrackId: string;
              /** Command-owned replay identity and route snapshot fields. AiRuntime may select an app-scoped device. */
              routeId?: string;
              targetDeviceId?: string;
              targetParameterId?: string;
              gain?: number;
              tap?: 'pre-fader' | 'post-fader';
              clapDetector?: {
                  pluginId: string;
                  /** The loaded CLAP class's own ID, which the plug-in registry reports separately from its key. */
                  descriptorId: string;
                  sourceChannel: 'left' | 'right';
                  portId: number;
              };
              vst3Detector?: {
                  pluginId: string;
                  /** The loaded VST3 class's own ID, which the plug-in registry reports separately from its key. */
                  descriptorId: string;
                  sourceChannel: 'left' | 'right';
                  portName: string;
              };
          };
      }
    | {
          type: 'removeSidechainRoute';
          payload: {
              sourceTrackId: string;
              targetTrackId: string;
              /** Command-owned replay identity and exact removed route snapshot. AiRuntime exposes only endpoints. */
              routeId?: string;
              targetDeviceId?: string;
              targetParameterId?: string;
              gain?: number;
              tap?: 'pre-fader' | 'post-fader';
              clapDetector?: {
                  pluginId: string;
                  /** The loaded CLAP class's own ID, which the plug-in registry reports separately from its key. */
                  descriptorId: string;
                  sourceChannel: 'left' | 'right';
                  portId: number;
              };
              vst3Detector?: {
                  pluginId: string;
                  /** The loaded VST3 class's own ID, which the plug-in registry reports separately from its key. */
                  descriptorId: string;
                  sourceChannel: 'left' | 'right';
                  portName: string;
              };
          };
      };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        arrangementDevice: ArrangementDeviceAppAction;
    }
}
