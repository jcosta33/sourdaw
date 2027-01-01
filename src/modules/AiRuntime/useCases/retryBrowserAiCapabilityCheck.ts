import { capabilityStore } from '#/modules/BrowserAi/stores';
import { detectCapabilities } from '#/modules/BrowserAi/useCases';
import { readRecordingEngaged, transportStore } from '#/modules/Transport/stores';

type RetryBrowserAiCapabilityCheckResult = 'started' | 'skipped-busy' | 'skipped-not-timed-out';

/**
 * Retries Browser AI capability detection when the startup GPU probe timed out,
 * skipping while transport playback or recording is active.
 */
export async function retryBrowserAiCapabilityCheck(): Promise<RetryBrowserAiCapabilityCheckResult> {
    if (capabilityStore.value?.phase !== 'timed-out') {
        return 'skipped-not-timed-out';
    }
    if (transportStore.value?.isPlaying === true || readRecordingEngaged()) {
        return 'skipped-busy';
    }
    await detectCapabilities({ forceRefresh: true, measureInference: false });
    return 'started';
}
