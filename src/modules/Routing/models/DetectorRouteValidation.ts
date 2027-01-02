function isRouteKey(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

export function hasDetectorRouteKeys(value: object): boolean {
    return (
        'id' in value &&
        isRouteKey(value.id) &&
        'sourceTrackId' in value &&
        isRouteKey(value.sourceTrackId) &&
        'targetTrackId' in value &&
        isRouteKey(value.targetTrackId) &&
        value.sourceTrackId !== value.targetTrackId &&
        'targetDeviceId' in value &&
        isRouteKey(value.targetDeviceId)
    );
}

export function isDetectorPluginIdentity(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function isDetectorSourceChannel(value: unknown): value is 'left' | 'right' {
    return value === 'left' || value === 'right';
}
