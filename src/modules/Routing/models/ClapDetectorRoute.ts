import {
    hasDetectorRouteKeys,
    isDetectorPluginIdentity,
    isDetectorSourceChannel,
} from './detectorRouteValidation';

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

function isClapPortId(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 0xffff_ffff;
}

function isClapEndpoint(value: unknown): boolean {
    return (
        value !== null &&
        typeof value === 'object' &&
        'pluginId' in value &&
        isDetectorPluginIdentity(value.pluginId) &&
        'descriptorId' in value &&
        isDetectorPluginIdentity(value.descriptorId) &&
        'sourceChannel' in value &&
        isDetectorSourceChannel(value.sourceChannel) &&
        'portId' in value &&
        isClapPortId(value.portId)
    );
}

export function isClapDetectorRoute(value: unknown): value is ClapDetectorRoute {
    return (
        value !== null &&
        typeof value === 'object' &&
        hasDetectorRouteKeys(value) &&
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
