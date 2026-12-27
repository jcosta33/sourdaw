import { type FaustPolyDspGenerator } from '@grame/faustwasm';

import {
    OFFLINE_FAUST_REGISTRAR,
    OFFLINE_FAUST_REGISTER,
    OFFLINE_FAUST_RUNTIME,
    type OfflineFaustNote,
    type RegisterOfflineFaust,
} from '#/infra/audioWorklet/offlineFaustMessages';
import { advanceWorkletFrameClock, createWorkletFrameClock } from '#/infra/audioWorklet/workletFrameClock';

// Faust's worklet runs 128-frame blocks.
const FAUST_BLOCK_FRAMES = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOfflineNote(note: unknown): note is OfflineFaustNote {
    return (
        isRecord(note) &&
        (note.type === 'keyOn' || note.type === 'keyOff') &&
        typeof note.frame === 'number' &&
        Number.isSafeInteger(note.frame) &&
        note.frame % FAUST_BLOCK_FRAMES === 0 &&
        Number.isFinite(note.channel) &&
        Number.isFinite(note.pitch) &&
        Number.isFinite(note.velocity)
    );
}

function validateNotePlan(notes: unknown, renderFrames: unknown): asserts notes is readonly OfflineFaustNote[] {
    if (typeof renderFrames !== 'number' || !Number.isSafeInteger(renderFrames) || renderFrames <= 0) {
        throw new TypeError('Invalid Faust offline render length');
    }
    if (!Array.isArray(notes)) {
        throw new TypeError('Invalid Faust offline note plan');
    }
    const entries: readonly unknown[] = notes;
    let previousFrame = 0;
    for (const note of entries) {
        if (!isOfflineNote(note) || note.frame < previousFrame || note.frame >= renderFrames) {
            throw new TypeError('Invalid Faust offline note plan');
        }
        previousFrame = note.frame;
    }
}

function readFactory(value: unknown): RegisterOfflineFaust['voiceFactory'] {
    if (!isRecord(value) || typeof value.json !== 'string' || !(value.module instanceof WebAssembly.Module)) {
        throw new TypeError('Invalid Faust offline processor factory');
    }
    return { json: value.json, module: value.module };
}

type ProcessorConstructor = Parameters<typeof registerProcessor>[1];
type FaustWorkletScope = typeof globalThis & {
    [OFFLINE_FAUST_REGISTER]: (name: string) => void;
    [OFFLINE_FAUST_RUNTIME]?: typeof FaustPolyDspGenerator;
};
const scope = globalThis as FaustWorkletScope;
const preparedProcessors = new Map<string, ProcessorConstructor>();

scope[OFFLINE_FAUST_REGISTER] = (name) => {
    const processor = preparedProcessors.get(name);
    if (!processor) {
        throw new Error('Faust offline processor registration was not prepared');
    }
    preparedProcessors.delete(name);
    registerProcessor(name, processor);
};

async function prepareOfflineFaust(data: Record<string, unknown>): Promise<void> {
    const { processorName, dspName } = data;
    if (typeof processorName !== 'string' || typeof dspName !== 'string') {
        throw new TypeError('Invalid Faust offline processor registration');
    }
    const voiceFactory = readFactory(data.voiceFactory);
    const effectFactory = data.effectFactory === null ? null : readFactory(data.effectFactory);
    const Generator = scope[OFFLINE_FAUST_RUNTIME];
    if (!Generator) {
        throw new Error('Faust offline worklet runtime is missing');
    }
    const VendorProcessor = await new Generator().createAudioWorkletProcessor(
        dspName,
        voiceFactory,
        effectFactory,
        `${processorName}-base`
    );
    class OfflineFaustProcessor extends VendorProcessor {
        declare keyOn: (channel: number, pitch: number, velocity: number) => void;
        declare keyOff: (channel: number, pitch: number, velocity: number) => void;

        private notes: readonly OfflineFaustNote[] | null = null;
        private nextNote = 0;
        private started = false;
        private readonly clock = createWorkletFrameClock();

        constructor(...args: unknown[]) {
            super(args[0] as AudioWorkletNodeOptions);
            this.port.addEventListener('message', this.admit);
        }

        private readonly admit = ({ data }: MessageEvent<unknown>): void => {
            if (!isRecord(data) || data.type !== 'admit-offline-faust-notes') {
                return;
            }
            this.port.removeEventListener('message', this.admit);
            try {
                if (this.started) {
                    throw new Error('Faust offline notes arrived after rendering started');
                }
                validateNotePlan(data.notes, data.renderFrames);
                this.notes = data.notes;
                this.port.postMessage({ type: 'ready' });
            } catch (error) {
                this.port.postMessage({ type: 'error', message: String(error) });
            }
        };

        process(
            inputs: Float32Array[][],
            outputs: Float32Array[][],
            parameters: Record<string, Float32Array>
        ): boolean {
            this.started = true;
            const blockStart = advanceWorkletFrameClock(this.clock, currentFrame, FAUST_BLOCK_FRAMES);
            const notes = this.notes;
            for (let note = notes?.[this.nextNote]; note && note.frame <= blockStart; note = notes?.[this.nextNote]) {
                if (note.frame < blockStart) {
                    throw new Error('Faust offline processor missed a note quantum');
                }
                this[note.type](note.channel, note.pitch, note.velocity);
                this.nextNote++;
            }
            if (notes && this.nextNote === notes.length) {
                this.notes = null;
            }
            return super.process(inputs, outputs, parameters);
        }
    }
    preparedProcessors.set(processorName, OfflineFaustProcessor);
}

class OfflineFaustRegistrar extends AudioWorkletProcessor {
    constructor() {
        super();
        this.port.onmessage = ({ data }: MessageEvent<unknown>) => {
            if (!isRecord(data) || data.type !== 'register-offline-faust') {
                return;
            }
            this.port.onmessage = null;
            void prepareOfflineFaust(data).then(
                () => this.port.postMessage({ type: 'ready' }),
                (error: unknown) => this.port.postMessage({ type: 'error', message: String(error) })
            );
        };
    }

    process(): boolean {
        return false;
    }
}

registerProcessor(OFFLINE_FAUST_REGISTRAR, OfflineFaustRegistrar);
