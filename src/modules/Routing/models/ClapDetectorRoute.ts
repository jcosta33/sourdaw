export type ClapDetectorRoute = Readonly<{
    id: string;
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
    clapDetector: Readonly<{
        pluginId: string;
        descriptorId: string;
        sourceChannel: 'left' | 'right';
        portId: number;
    }>;
}>;

function isRouteKey(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function hasRouteKeys(value: object): boolean {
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

function isPluginIdentity(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function isClapSourceChannel(value: unknown): boolean {
    return value === 'left' || value === 'right';
}

function isClapPortId(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 0xffff_ffff;
}

function isClapEndpoint(value: unknown): boolean {
    return (
        value !== null &&
        typeof value === 'object' &&
        'pluginId' in value &&
        isPluginIdentity(value.pluginId) &&
        'descriptorId' in value &&
        isPluginIdentity(value.descriptorId) &&
        'sourceChannel' in value &&
        isClapSourceChannel(value.sourceChannel) &&
        'portId' in value &&
        isClapPortId(value.portId)
    );
}

export function isClapDetectorRoute(value: unknown): value is ClapDetectorRoute {
    return (
        value !== null &&
        typeof value === 'object' &&
        hasRouteKeys(value) &&
        'clapDetector' in value &&
        isClapEndpoint(value.clapDetector)
    );
}

export function copyClapDetectorRoute(route: ClapDetectorRoute): ClapDetectorRoute {
    const { id, sourceTrackId, targetTrackId, targetDeviceId, clapDetector } = route;
    const { pluginId, descriptorId, sourceChannel, portId } = clapDetector;
    return {
        id,
        sourceTrackId,
        targetTrackId,
        targetDeviceId,
        clapDetector: { pluginId, descriptorId, sourceChannel, portId },
    };
}
