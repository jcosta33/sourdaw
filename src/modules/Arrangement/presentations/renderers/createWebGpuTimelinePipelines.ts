import { type ClipLabelTextureCache, createClipLabelTextureCache } from './createClipLabelTextureCache';
import { FLOATS_PER_VERTEX } from './webGpuQuadBatch';
import { webGpuTimelinePass } from './webGpuTimelinePass';
import { WGSL_SHADER, WGSL_TEXT_SHADER } from './webGpuTimelineShaders';

const { FLOATS_PER_TEXT_VERTEX, MAX_LABELS } = webGpuTimelinePass;

export type WebGpuTimelinePipelines = {
    pipeline: GPURenderPipeline;
    textPipeline: GPURenderPipeline;
    labelCache: ClipLabelTextureCache;
};

function createQuadRenderPipeline(device: GPUDevice, format: GPUTextureFormat): GPURenderPipeline {
    const shaderModule = device.createShaderModule({ code: WGSL_SHADER });
    return device.createRenderPipeline({
        layout: 'auto',
        vertex: {
            module: shaderModule,
            entryPoint: 'vs_main',
            buffers: [
                {
                    arrayStride: FLOATS_PER_VERTEX * 4, // bytes
                    attributes: [
                        { shaderLocation: 0, offset: 0, format: 'float32x2' }, // xy
                        { shaderLocation: 1, offset: 2 * 4, format: 'float32x4' }, // rgba
                    ],
                },
            ],
        },
        fragment: {
            module: shaderModule,
            entryPoint: 'fs_main',
            targets: [
                {
                    format,
                    blend: {
                        color: {
                            srcFactor: 'src-alpha',
                            dstFactor: 'one-minus-src-alpha',
                            operation: 'add',
                        },
                        alpha: {
                            srcFactor: 'one',
                            dstFactor: 'one-minus-src-alpha',
                            operation: 'add',
                        },
                    },
                },
            ],
        },
        primitive: { topology: 'triangle-list' },
    });
}

function createTextRenderPipeline(device: GPUDevice, format: GPUTextureFormat): GPURenderPipeline {
    const textShaderModule = device.createShaderModule({ code: WGSL_TEXT_SHADER });
    return device.createRenderPipeline({
        layout: 'auto',
        vertex: {
            module: textShaderModule,
            entryPoint: 'vs_text',
            buffers: [
                {
                    arrayStride: FLOATS_PER_TEXT_VERTEX * 4,
                    attributes: [
                        { shaderLocation: 0, offset: 0, format: 'float32x2' }, // xy
                        { shaderLocation: 1, offset: 2 * 4, format: 'float32x2' }, // uv
                    ],
                },
            ],
        },
        fragment: {
            module: textShaderModule,
            entryPoint: 'fs_text',
            targets: [
                {
                    format,
                    blend: {
                        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                    },
                },
            ],
        },
        primitive: { topology: 'triangle-list' },
    });
}

export function createWebGpuTimelinePipelines(device: GPUDevice, format: GPUTextureFormat): WebGpuTimelinePipelines {
    const pipeline = createQuadRenderPipeline(device, format);
    // WebGPU draws no text of its own; labels are rasterised to a hidden
    // canvas's 2D context, uploaded as textures and composited here
    // as one quad each. Alpha is premultiplied by the upload, so the source
    // factor is `one` rather than `src-alpha`.
    const textPipeline = createTextRenderPipeline(device, format);
    const labelSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const labelCache = createClipLabelTextureCache({
        device,
        bindGroupLayout: textPipeline.getBindGroupLayout(0),
        sampler: labelSampler,
        // One frame can draw up to `MAX_LABELS` distinct names, so the cache
        // has to be able to hold that many or every frame throws away work
        // the next one immediately redoes. Retaining less is safe — the
        // cache pins the open frame's entries — but it is not free, so the
        // two numbers are deliberately the same one.
        maxCachedLabels: MAX_LABELS,
    });
    return { pipeline, textPipeline, labelCache };
}
