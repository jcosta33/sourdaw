import { removeWaveforms, waveformStore } from '../../stores/waveformStore';

/** Takes back a request still waiting its turn, so rows in view are not served after rows scrolled past. */
export function withdrawSampleWaveformRequest(sampleId: string): void {
    // Every row leaving view asks, and most have nothing waiting.
    if (waveformStore.value?.bySampleId.get(sampleId)?.status !== 'queued') {
        return;
    }
    removeWaveforms((candidateId) => candidateId === sampleId);
}
