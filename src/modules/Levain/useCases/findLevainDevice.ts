/**
 * The first device on a chain that is a Levain, or `undefined` when the chain holds none.
 *
 * Levain names its own persisted type here, so callers outside the module ask
 * the question instead of comparing the string (ADR 0063). The match is exact:
 * `Levain`, `''` and inherited names such as `constructor` are not Levain.
 */
export function findLevainDevice<Device extends { readonly type: string }>(
    devices: readonly Device[]
): Device | undefined {
    return devices.find((device) => device.type === 'levain');
}
