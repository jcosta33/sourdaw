import { resolveDrumKitBy } from './deviceCapabilities/resolveDrumKitBy';
import { resolveDrumKitOutputGain } from './deviceCapabilities/resolveDrumKitOutputGain';

type DrumKitDeviceValues = { type: string; parameterValues: Record<string, number> };

export type ResolveDrumKitVoiceInput<KitDef, Kit> = {
    devices: DrumKitDeviceValues[];
    receivesOnDrumKit: boolean;
    getDrumKitDefByIndex: (kitIndex: number) => KitDef | null | undefined;
    resolveFactoryKit: (devices: DrumKitDeviceValues[]) => Kit | null;
};

/**
 * One drum-kit voice decision for live playback and offline render: the
 * dedicated definition a drum device's kit index selects wins over the factory
 * kit, and the factory kit is never resolved when the definition exists or when
 * the track does not receive its notes on a drum kit. The device's output gain
 * is read whichever voice wins.
 */
export function resolveDrumKitVoice<KitDef, Kit>({
    devices,
    receivesOnDrumKit,
    getDrumKitDefByIndex,
    resolveFactoryKit,
}: ResolveDrumKitVoiceInput<KitDef, Kit>): { kitDef: KitDef | null; drumKit: Kit | null; gain: number } {
    const gain = resolveDrumKitOutputGain(devices);
    if (!receivesOnDrumKit) {
        return { kitDef: null, drumKit: null, gain };
    }

    const kitDef = resolveDrumKitBy(devices, getDrumKitDefByIndex);
    if (kitDef) {
        return { kitDef, drumKit: null, gain };
    }
    return { kitDef: null, drumKit: resolveFactoryKit(devices), gain };
}
