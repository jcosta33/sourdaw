const KOKORO_REVISION = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';
export const KOKORO_BASE_URL = `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/${KOKORO_REVISION}`;

export const KOKORO_MODEL_ARTIFACT = Object.freeze({
    id: 'kokoro-82m-q8-1939ad2a',
    path: 'onnx/model_q8f16.onnx',
    sizeBytes: 86_033_585,
    sha256: '04c658aec1b6008857c2ad10f8c589d4180d0ec427e7e6118ceb487e215c3cd0',
    url: `${KOKORO_BASE_URL}/onnx/model_q8f16.onnx`,
});
