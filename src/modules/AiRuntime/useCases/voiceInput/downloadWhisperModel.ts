import { MODEL_RELEASE_ADMISSION } from '#/infra/release/modelReleaseAdmission';

import { fetchWhisperModelBytes } from '../../repositories/voiceInput/fetchWhisperModelBytes';
import { sha256WhisperModelBytes } from '../../repositories/voiceInput/sha256WhisperModelBytes';
import { WHISPER_MODEL_ARTIFACT } from '../../repositories/voiceInput/whisperModelArtifact';
import { storeVerifiedWhisperModel } from '../../repositories/voiceNativeAdapter/storeVerifiedWhisperModel';
import { voiceInputAvailabilityStore } from '../../stores/voiceInputAvailabilityStore';
import { voiceModelSetupStore } from '../../stores/voiceModelSetupStore';
import { loadCachedWhisperModel } from '../voiceDictation/loadCachedWhisperModel';

export type DownloadWhisperModelOptions = {
    downloadConsent?: boolean;
    onProgress?: (progress: number) => void;
    signal?: AbortSignal;
};

async function verifyDownloadedModelBytes(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (bytes.byteLength !== WHISPER_MODEL_ARTIFACT.sizeBytes) {
        throw new Error(
            `Whisper model size mismatch: expected ${String(WHISPER_MODEL_ARTIFACT.sizeBytes)} bytes, received ${String(bytes.byteLength)}`
        );
    }
    if ((await sha256WhisperModelBytes(bytes)) !== WHISPER_MODEL_ARTIFACT.sha256) {
        throw new Error('Whisper model digest mismatch — the download was not stored.');
    }
}

function retryableMessage(error: unknown, signal: AbortSignal | undefined): string {
    if (signal?.aborted === true || (error instanceof DOMException && error.name === 'AbortError')) {
        return 'The model download was interrupted before completion. Nothing was stored; retry whenever you are ready.';
    }
    return error instanceof Error ? error.message : String(error);
}

/**
 * Download, verify and install the pinned Whisper speech model behind an
 * explicit user gesture.
 *
 * The consent gate is first and unconditional: without `downloadConsent:
 * true` this throws before any fetch, which is what keeps the
 * no-implicit-download guarantee. Every later failure — network, interruption,
 * digest mismatch, native refusal, or failure to load the installed model — is
 * reported through `voiceModelSetupStore` as a retryable `error`. Failures before
 * installation leave the native cache untouched; a load failure can leave verified
 * bytes installed. The promise resolves rather than reporting twice at the caller.
 */
export async function downloadWhisperModel(options: DownloadWhisperModelOptions = {}): Promise<void> {
    if (options.downloadConsent !== true) {
        throw new Error('Explicit model-download consent is required before the Whisper speech model can be fetched.');
    }
    if (!MODEL_RELEASE_ADMISSION.whisper) {
        throw new Error('Local Whisper is withheld by this release.');
    }

    const reportProgress = (progress: number): void => {
        const clamped = Math.min(1, Math.max(0, progress));
        voiceModelSetupStore.set({ state: 'downloading', progress: clamped });
        options.onProgress?.(clamped);
    };
    reportProgress(0);

    try {
        options.signal?.throwIfAborted();
        const bytes = await fetchWhisperModelBytes(options.signal, reportProgress);
        options.signal?.throwIfAborted();
        await verifyDownloadedModelBytes(bytes);
        options.signal?.throwIfAborted();
        await storeVerifiedWhisperModel(bytes);
        // The verified store is on disk; loading it back through the existing
        // cache-only boundary both arms dictation and proves the install.
        await loadCachedWhisperModel();
    } catch (error) {
        voiceModelSetupStore.set({ state: 'error', message: retryableMessage(error, options.signal) });
        return;
    }

    voiceModelSetupStore.set({ state: 'ready' });
    voiceInputAvailabilityStore.set({ hasVerifiedLocalModel: true });
}
