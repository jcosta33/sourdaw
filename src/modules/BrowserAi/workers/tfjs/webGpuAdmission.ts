export type VerifiedWebGpuDevice = {
    adapter: GPUAdapter;
    device: GPUDevice;
};

/** Fail closed unless Chrome exposes a core adapter proven not to be a software fallback. */
export async function requireHardwareWebGpu(gpu: GPU | undefined): Promise<VerifiedWebGpuDevice> {
    if (gpu === undefined) {
        throw new Error('DDSP requires hardware WebGPU');
    }
    let adapter: GPUAdapter | null;
    try {
        adapter = await gpu.requestAdapter({
            powerPreference: 'high-performance',
            featureLevel: 'core',
            forceFallbackAdapter: false,
        });
    } catch (error) {
        throw new Error('DDSP requires hardware WebGPU', { cause: error });
    }
    if (adapter === null) {
        throw new Error('DDSP requires hardware WebGPU');
    }
    let isFallbackAdapter: unknown;
    try {
        isFallbackAdapter = Reflect.get(adapter.info, 'isFallbackAdapter');
    } catch (error) {
        throw new Error('DDSP requires hardware WebGPU', { cause: error });
    }
    if (isFallbackAdapter !== false) {
        throw new Error('DDSP requires hardware WebGPU');
    }
    const requiredFeatures: GPUFeatureName[] = [];
    if (adapter.features.has('timestamp-query')) {
        requiredFeatures.push('timestamp-query');
    }
    if (adapter.features.has('bgra8unorm-storage')) {
        requiredFeatures.push('bgra8unorm-storage');
    }
    const requiredLimits = {
        maxComputeWorkgroupStorageSize: adapter.limits.maxComputeWorkgroupStorageSize,
        maxComputeWorkgroupsPerDimension: adapter.limits.maxComputeWorkgroupsPerDimension,
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
        maxComputeWorkgroupSizeX: adapter.limits.maxComputeWorkgroupSizeX,
        maxComputeInvocationsPerWorkgroup: adapter.limits.maxComputeInvocationsPerWorkgroup,
    };
    try {
        const device = await adapter.requestDevice({ requiredFeatures, requiredLimits });
        return { adapter, device };
    } catch (error) {
        throw new Error('DDSP requires hardware WebGPU', { cause: error });
    }
}
