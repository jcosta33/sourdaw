export function isDeviceIdList(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.every((id) => typeof id === 'string' && id.length > 0);
}

/**
 * The chain `removeDevice` must expect after an `addDevice` inserted `deviceId`
 * at the position a guarded add resolves: after a uniquely named anchor,
 * otherwise at the end.
 */
export function chainWithDeviceIdInsertedAtForwardPosition(
    preAddDeviceIds: readonly string[],
    afterDeviceId: string | undefined,
    deviceId: string
): readonly string[] {
    if (afterDeviceId === undefined) {
        return [...preAddDeviceIds, deviceId];
    }
    const anchorIndex = preAddDeviceIds.indexOf(afterDeviceId);
    const anchorIsUnique = anchorIndex >= 0 && preAddDeviceIds.lastIndexOf(afterDeviceId) === anchorIndex;
    const insertionIndex = anchorIsUnique ? anchorIndex + 1 : preAddDeviceIds.length;
    return [...preAddDeviceIds.slice(0, insertionIndex), deviceId, ...preAddDeviceIds.slice(insertionIndex)];
}

/** The pre-remove chain without the removed id, or null when it is not named exactly once. */
export function chainWithoutDeviceIdOnce(
    preRemoveDeviceIds: readonly string[],
    deviceId: string
): readonly string[] | null {
    let occurrences = 0;
    const remaining: string[] = [];
    for (const id of preRemoveDeviceIds) {
        if (id === deviceId) {
            occurrences += 1;
            continue;
        }
        remaining.push(id);
    }
    return occurrences === 1 ? remaining : null;
}
