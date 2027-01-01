import type { trackStore } from '#/modules/Arrangement/stores';
import type { automationStore } from '#/modules/Automation/stores';

export const automationState: {
    /**
     * Per-parameter exponential slew state for plugin automation. The IIR
     * coefficient (AUTOMATION_SLEW_ALPHA, 0.4), its one-tick step (slewStep)
     * and the movement below which a dispatch is not worth making
     * (AUTOMATION_SLEW_EPSILON) are the shared automation slew values the
     * offline render replicates for device-param parity, and which the native
     * producer's segment conversion reads for the same reason. ~99% of target
     * reached in ~9 ticks (~90ms at 100Hz). Do not re-inline them.
     */
    pluginParamSlew: Map<string, Map<string, number>>;
    trackIndex: Map<string, NonNullable<typeof trackStore.value>['tracks'][number]>;
    /**
     * Whether each device was bypassed the last tick a lane reached it. The
     * bypassed → live edge is the one moment a carried device needs a write
     * from here: the engine discards a stamp due at a bypassed effect,
     * so a plugin that comes back would otherwise resume at its pre-bypass
     * value until the curve moved far enough to stamp again.
     */
    lastBypassed: Map<string, boolean>;
    /**
     * The scheduler discontinuity epoch observed on the previous tick. When it
     * advances (seek, loop-wrap, follow-action jump) the next apply snaps every
     * plugin-param slew to its target instead of gliding from the pre-jump value.
     */
    lastDiscontinuityEpoch: number | undefined;
    rootIdentity: string | undefined;
    schedulerGeneration: number | undefined;
    lastTrackStoreState: typeof trackStore.value | undefined;
    /**
     * Lane ids that wrote their parameter on the previous tick. The
     * driving → not-driving edge is what triggers the one-shot restore of the
     * manual base; without it a gated lane would either strand the parameter or
     * fight the UI by rewriting the base every tick.
     */
    drivingLanes: Map<string, NonNullable<typeof automationStore.value>['lanes'][number]>;
    appliedMixerGains: Map<string, number>;
    appliedMixerPans: Map<string, number>;
    deliveredLanes: Map<string, { trackId: string; deviceId: string; paramId: string; value: number }>;
    deliveredLaneSnapshot: NonNullable<typeof automationStore.value>['lanes'] | undefined;
} = {
    pluginParamSlew: new Map<string, Map<string, number>>(),
    trackIndex: new Map<string, NonNullable<typeof trackStore.value>['tracks'][number]>(),
    lastBypassed: new Map<string, boolean>(),
    lastDiscontinuityEpoch: undefined,
    rootIdentity: undefined,
    schedulerGeneration: undefined,
    lastTrackStoreState: undefined,
    drivingLanes: new Map(),
    appliedMixerGains: new Map(),
    appliedMixerPans: new Map(),
    deliveredLanes: new Map(),
    deliveredLaneSnapshot: undefined,
};
