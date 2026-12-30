import { createStore } from '#/infra/store/createStore';

export type SampleWaveform = {
    libraryRootId: string;
    /** The file version the sample was tried at. */
    version: string;
    /** Absent while they are being taken, and for good when the sample cannot be read. */
    peaks?: readonly number[];
};

type WaveformState = {
    bySampleId: ReadonlyMap<string, SampleWaveform>;
};

export const waveformStore = createStore<WaveformState>({ initialData: { bySampleId: new Map() } });

export function setSampleWaveform(sampleId: string, waveform: SampleWaveform): void {
    const bySampleId = new Map(waveformStore.value?.bySampleId);
    bySampleId.set(sampleId, waveform);
    waveformStore.set({ bySampleId });
}

export function removeRootWaveforms(libraryRootId: string): void {
    const bySampleId = new Map(waveformStore.value?.bySampleId);
    for (const [sampleId, waveform] of bySampleId) {
        if (waveform.libraryRootId === libraryRootId) {
            bySampleId.delete(sampleId);
        }
    }
    waveformStore.set({ bySampleId });
}
