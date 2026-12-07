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

export function isClapDetectorRoute(value: unknown): value is ClapDetectorRoute {
    if (
        !value ||
        typeof value !== 'object' ||
        !('id' in value && typeof value.id === 'string' && value.id.length > 0) ||
        !('sourceTrackId' in value && typeof value.sourceTrackId === 'string' && value.sourceTrackId.length > 0) ||
        !('targetTrackId' in value && typeof value.targetTrackId === 'string' && value.targetTrackId.length > 0) ||
        value.sourceTrackId === value.targetTrackId ||
        !('targetDeviceId' in value && typeof value.targetDeviceId === 'string' && value.targetDeviceId.length > 0) ||
        !('clapDetector' in value)
    ) {
        return false;
    }

    const detector = value.clapDetector;
    return (
        detector !== null &&
        typeof detector === 'object' &&
        'pluginId' in detector &&
        typeof detector.pluginId === 'string' &&
        detector.pluginId.trim().length > 0 &&
        'descriptorId' in detector &&
        typeof detector.descriptorId === 'string' &&
        detector.descriptorId.trim().length > 0 &&
        'sourceChannel' in detector &&
        (detector.sourceChannel === 'left' || detector.sourceChannel === 'right') &&
        'portId' in detector &&
        typeof detector.portId === 'number' &&
        Number.isInteger(detector.portId) &&
        detector.portId >= 0 &&
        detector.portId < 0xffff_ffff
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
