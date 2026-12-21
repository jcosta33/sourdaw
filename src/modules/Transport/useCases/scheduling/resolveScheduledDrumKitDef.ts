import { resolveDrumKitBy } from '#/modules/AudioEngine/useCases';

export function resolveScheduledDrumKitDef<Kit>(input: {
    devices: readonly { type: string; parameterValues: Record<string, number> }[];
    receivesOnDrumKit: boolean;
    lookup: (kitIndex: number) => Kit | null;
}): Kit | null {
    if (!input.receivesOnDrumKit) {
        return null;
    }
    return resolveDrumKitBy(input.devices, input.lookup);
}
