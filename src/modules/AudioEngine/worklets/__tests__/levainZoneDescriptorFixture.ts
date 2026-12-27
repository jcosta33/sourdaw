export function descriptorChunkFixture(data: unknown): unknown {
    if (typeof data !== 'object' || data === null || !('type' in data) || data.type !== 'addZone') {
        return data;
    }
    const { type: _type, loadToken, ...descriptor } = data as { type: string; loadToken: number; zoneId: number };
    return { type: 'zoneDescriptorChunk', loadToken, start: descriptor.zoneId, descriptors: [descriptor] };
}
