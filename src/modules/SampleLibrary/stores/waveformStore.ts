import { createStore } from '#/infra/store/createStore';

export type SampleWaveform = {
    libraryRootId: string;
    /** The file version the sample was tried at. */
    version: string;
} & (
    | { status: 'pending' }
    | { status: 'drawn'; peaks: readonly number[] }
    /** The sample cannot be read or is too large for a row. */
    | { status: 'none' }
);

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

export function removeRootWaveforms(libraryRootId: string): void {
    const bySampleId = new Map(waveformStore.value?.bySampleId);
    for (const [sampleId, waveform] of bySampleId) {
        if (waveform.libraryRootId === libraryRootId) {
            bySampleId.delete(sampleId);
        }
    }
    waveformStore.set({ bySampleId });
}
