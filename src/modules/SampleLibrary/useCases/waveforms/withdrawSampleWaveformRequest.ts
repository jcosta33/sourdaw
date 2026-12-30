import { removeWaveforms } from '../../stores/waveformStore';

/** Takes back a request still waiting its turn, so rows in view are not served after rows scrolled past. */
export function withdrawSampleWaveformRequest(sampleId: string): void {
    removeWaveforms((candidateId, waveform) => candidateId === sampleId && waveform.status === 'queued');
}
