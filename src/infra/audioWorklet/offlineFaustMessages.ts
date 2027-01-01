import type { LooseFaustDspFactory } from '@grame/faustwasm';

export const OFFLINE_FAUST_REGISTER = 'registerSourdawOfflineFaust';
export const OFFLINE_FAUST_RUNTIME = 'sourdawOfflineFaustGenerator';
export const OFFLINE_FAUST_MONO_RUNTIME = 'sourdawOfflineFaustMonoGenerator';
export const OFFLINE_FAUST_REGISTRAR = 'sourdaw-offline-faust-registrar';

export type RegisterOfflineFaust = {
    type: 'register-offline-faust';
    processorName: string;
    dspName: string;
    voiceFactory: LooseFaustDspFactory;
    effectFactory: LooseFaustDspFactory | null;
};

export type RegisterOfflineFaustMono = {
    type: 'register-offline-faust-mono';
    processorName: string;
    dspName: string;
    factory: LooseFaustDspFactory;
};

export type OfflineFaustNote = {
    type: 'keyOn' | 'keyOff';
    frame: number;
    channel: number;
    pitch: number;
    velocity: number;
};

export type AdmitOfflineFaustNotes = {
    type: 'admit-offline-faust-notes';
    renderFrames: number;
    notes: readonly OfflineFaustNote[];
};
