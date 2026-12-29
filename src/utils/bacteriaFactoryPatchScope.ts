/**
 * The shared-chunk `deviceState.data` fields a Bacteria factory patch owns.
 *
 * The name lives in `src/utils` because both the Bacteria owner and
 * Arrangement's device-chain planner/projector need the same default for an
 * older capture that omitted its scope: the planner is core domain and may not
 * import a device module, so a copy there would let the two sides drift.
 */
export const BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS = ['modAssignments'] as const;

/**
 * The scope of a factory-patch capture. Captures written before the payload
 * carried `deviceStateDataKeys` (six keys) owned the owner default; treating
 * them as unscoped would let an old preset undo overwrite every sibling chunk
 * field, including snapshots added later.
 */
export function resolveBacteriaFactoryPatchDeviceStateDataKeys(
    deviceStateDataKeys: readonly string[] | undefined
): readonly string[] {
    return deviceStateDataKeys ?? BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS;
}
