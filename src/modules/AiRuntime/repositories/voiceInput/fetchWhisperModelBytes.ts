import { WHISPER_MODEL_ARTIFACT } from './whisperModelArtifact';

export async function fetchWhisperModelBytes(
    signal: AbortSignal | undefined,
    reportProgress: (progress: number) => void
): Promise<Uint8Array<ArrayBuffer>> {
    const response = await fetch(WHISPER_MODEL_ARTIFACT.url, {
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: signal ?? null,
    });
    if (!response.ok) {
        throw new Error(`Whisper model download failed: HTTP ${String(response.status)}`);
    }
    if (response.body === null) {
        return new Uint8Array(await response.arrayBuffer());
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        chunks.push(value);
        received += value.byteLength;
        reportProgress(received / WHISPER_MODEL_ARTIFACT.sizeBytes);
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}
