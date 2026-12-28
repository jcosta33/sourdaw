import { type GrinderFactoryPresetAction } from '../events/grinderAppActions';

type Effect = (payload: GrinderFactoryPresetAction['payload']) => void;
let effect: Effect | null = null;

/**
 * Plays a committed Grinder factory preset on the live engine. Grinder may not
 * import the engine, so the composition root (`#/app/registerDeviceEnginePorts`)
 * fills this at boot, before command handlers are registered and so before
 * any preset can commit. Publishing unfilled throws rather than skipping the
 * runtime write, which would leave the engine playing the old patch under a
 * committed preset.
 */
export const grinderFactoryPresetRuntimePort = {
    setEffect(next: Effect): void {
        effect = next;
    },
    publish(payload: GrinderFactoryPresetAction['payload']): void {
        if (effect === null) {
            throw new Error(
                'grinderFactoryPresetRuntimePort.publish: no runtime preset effect is registered; call registerDeviceEnginePorts() from #/app/registerDeviceEnginePorts (bootstrap does this)'
            );
        }
        effect(payload);
    },
};
