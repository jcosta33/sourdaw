export const YEAST_DEVICE_TYPE = 'yeast';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** A string field inside a time-operation codec object node, or `undefined` when it is absent or not a string. */
function codecStringField(entries: unknown, key: string): string | undefined {
    if (!Array.isArray(entries)) {
        return undefined;
    }
    for (const entry of entries) {
        if (!isRecord(entry) || entry.key !== key) {
            continue;
        }
        const value = entry.value;
        if (isRecord(value) && value.type === 'string' && typeof value.value === 'string') {
            return value.value;
        }
    }
    return undefined;
}

function addYeastDevice(ids: Set<string>, deviceType: unknown, deviceId: unknown): void {
    if (deviceType === YEAST_DEVICE_TYPE && typeof deviceId === 'string') {
        ids.add(deviceId);
    }
}

function addCodecYeastDevices(node: Record<string, unknown>, ids: Set<string>): void {
    if (node.type !== 'object' || !Array.isArray(node.entries)) {
        return;
    }
    addYeastDevice(ids, codecStringField(node.entries, 'type'), codecStringField(node.entries, 'id'));
    addYeastDevice(ids, codecStringField(node.entries, 'deviceType'), codecStringField(node.entries, 'deviceId'));
}

function addSnapshotYeastDevices(node: Record<string, unknown>, ids: Set<string>): void {
    addYeastDevice(ids, node.type, node.id);
    addYeastDevice(ids, node.deviceType, node.deviceId);
}

/**
 * Every Yeast device id a value can restore: a device snapshot (`type`, `id`) or a creation payload
 * (`deviceType`, `deviceId`), plain or inside a time-operation codec object node. Fields are matched
 * by name and shape rather than by payload type, so an action added later that carries a device
 * snapshot is covered. The walk is iterative with a visited set, so no payload depth truncates it.
 */
export function collectYeastDeviceIds(value: unknown): string[] {
    const ids = new Set<string>();
    const visited = new Set<object>();
    const pending: unknown[] = [value];
    while (pending.length > 0) {
        const current = pending.pop();
        if (!isRecord(current) || visited.has(current)) {
            continue;
        }
        visited.add(current);
        if (Array.isArray(current)) {
            for (const item of current) {
                pending.push(item);
            }
            continue;
        }
        addCodecYeastDevices(current, ids);
        addSnapshotYeastDevices(current, ids);
        for (const child of Object.values(current)) {
            pending.push(child);
        }
    }
    return [...ids];
}
