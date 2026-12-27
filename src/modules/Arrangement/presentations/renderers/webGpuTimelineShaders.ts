export const WGSL_SHADER = /* wgsl */ `
struct VertexOut {
    @builtin(position) pos : vec4f,
    @location(0)       col : vec4f,
}

@vertex
fn vs_main(
    @location(0) xy : vec2f,
    @location(1) col: vec4f,
) -> VertexOut {
    var out : VertexOut;
    out.pos = vec4f(xy, 0.0, 1.0);
    out.col = col;
    return out;
}

@fragment
fn fs_main(@location(0) col: vec4f) -> @location(0) vec4f {
    return col;
}
`;

// Textured-quad shader for clip name labels. Each vertex carries xy (NDC) + uv.
export const WGSL_TEXT_SHADER = /* wgsl */ `
struct TextVertexOut {
    @builtin(position) pos : vec4f,
    @location(0)       uv  : vec2f,
}

@group(0) @binding(0) var label_sampler : sampler;
@group(0) @binding(1) var label_texture : texture_2d<f32>;

@vertex
fn vs_text(
    @location(0) xy : vec2f,
    @location(1) uv : vec2f,
) -> TextVertexOut {
    var out : TextVertexOut;
    out.pos = vec4f(xy, 0.0, 1.0);
    out.uv = uv;
    return out;
}

@fragment
fn fs_text(@location(0) uv: vec2f) -> @location(0) vec4f {
    return textureSample(label_texture, label_sampler, uv);
}
`;
