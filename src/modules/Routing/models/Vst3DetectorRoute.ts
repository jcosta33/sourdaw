import {
    hasDetectorRouteKeys,
    isDetectorPluginIdentity,
    isDetectorSourceChannel,
} from './detectorRouteValidation';

export type Vst3DetectorRoute = Readonly<{
    id: string;
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
    vst3Detector: Readonly<{
        pluginId: string;
        descriptorId: string;
        sourceChannel: 'left' | 'right';
        portName: string;
    }>;
}>;

function isVst3PortName(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isVst3Endpoint(value: unknown): boolean {
    return (
        value !== null &&
        typeof value === 'object' &&
        'pluginId' in value &&
        isDetectorPluginIdentity(value.pluginId) &&
        'descriptorId' in value &&
        isDetectorPluginIdentity(value.descriptorId) &&
        'sourceChannel' in value &&
        isDetectorSourceChannel(value.sourceChannel) &&
        'portName' in value &&
        isVst3PortName(value.portName)
    );
}

export function isVst3DetectorRoute(value: unknown): value is Vst3DetectorRoute {
    return (
        value !== null &&
        typeof value === 'object' &&
        hasDetectorRouteKeys(value) &&
        'vst3Detector' in value &&
        isVst3Endpoint(value.vst3Detector)
    );
}

export function copyVst3DetectorRoute(route: Vst3DetectorRoute): Vst3DetectorRoute {
    const { id, sourceTrackId, targetTrackId, targetDeviceId, vst3Detector } = route;
    const { pluginId, descriptorId, sourceChannel, portName } = vst3Detector;
    return {
        id,
        sourceTrackId,
        targetTrackId,
        targetDeviceId,
        vst3Detector: { pluginId, descriptorId, sourceChannel, portName },
    };
}
