import { createStore } from '#/infra/store/createStore';

type WaveformAttempt =
    /** Asked for and waiting its turn. */
    | { status: 'queued' }
    | { status: 'reading' }
    | { status: 'drawn'; peaks: readonly number[] }
    /** The sample cannot be read or is too large for a row. */
    | { status: 'none' };

export type SampleWaveform = {
    libraryRootId: string;
    /** The file version the sample was tried at. */
    version: string;
} & WaveformAttempt;

type WaveformState = {
    bySampleId: ReadonlyMap<string, SampleWaveform>;
};

export const waveformStore = createStore<WaveformState>({ initialData: { bySampleId: new Map() } });

export function setSampleWaveforms(entries: readonly (readonly [string, SampleWaveform])[]): void {
    const bySampleId = new Map(waveformStore.value?.bySampleId);
    for (const [sampleId, waveform] of entries) {
        bySampleId.set(sampleId, waveform);
    }
    waveformStore.set({ bySampleId });
}

export function setSampleWaveform(sampleId: string, waveform: SampleWaveform): void {
    setSampleWaveforms([[sampleId, waveform]]);
}

/** A removed sample is tried again the next time its row is seen. */
export function removeWaveforms(isRemoved: (sampleId: string, waveform: SampleWaveform) => boolean): void {
    const bySampleId = new Map(waveformStore.value?.bySampleId);
    const before = bySampleId.size;
    for (const [sampleId, waveform] of bySampleId) {
        if (isRemoved(sampleId, waveform)) {
            bySampleId.delete(sampleId);
        }
    }
    if (bySampleId.size < before) {
        waveformStore.set({ bySampleId });
    }
}

export function removeRootWaveforms(libraryRootId: string): void {
    removeWaveforms((_sampleId, waveform) => waveform.libraryRootId === libraryRootId);
}
