import { type FaustPolyDspGenerator } from '@grame/faustwasm';

import {
    type AdmitOfflineFaustNotes,
    OFFLINE_FAUST_REGISTRAR,
    OFFLINE_FAUST_REGISTER,
    OFFLINE_FAUST_RUNTIME,
    type OfflineFaustNote,
    type RegisterOfflineFaust,
} from '#/infra/audioWorklet/offlineFaustMessages';

function validateNotePlan({ notes, renderFrames }: AdmitOfflineFaustNotes): void {
    if (!Number.isSafeInteger(renderFrames) || renderFrames <= 0) {
        throw new Error('Invalid Faust offline render length');
    }
    let previousFrame = 0;
    for (const note of notes) {
        if (
            (note.type !== 'keyOn' && note.type !== 'keyOff') ||
            !Number.isSafeInteger(note.frame) ||
            // The normal Faust worklet processes 128-frame blocks.
            note.frame % 128 !== 0 ||
            note.frame < previousFrame ||
            note.frame >= renderFrames ||
            !Number.isFinite(note.channel) ||
            !Number.isFinite(note.pitch) ||
            !Number.isFinite(note.velocity)
        ) {
            throw new Error('Invalid Faust offline note plan');
        }
        previousFrame = note.frame;
    }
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

async function prepareOfflineFaust({
    processorName,
    dspName,
    voiceFactory,
    effectFactory,
}: RegisterOfflineFaust): Promise<void> {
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

        constructor(...args: unknown[]) {
            super(args[0] as AudioWorkletNodeOptions);
            this.port.addEventListener('message', this.admit);
        }

        private readonly admit = ({ data }: MessageEvent<AdmitOfflineFaustNotes>): void => {
            if (data.type !== 'admit-offline-faust-notes') {
                return;
            }
            this.port.removeEventListener('message', this.admit);
            try {
                if (this.started) {
                    throw new Error('Faust offline notes arrived after rendering started');
                }
                validateNotePlan(data);
                this.notes = data.notes;
                this.port.postMessage({ type: 'ready' });
            } catch (error) {
                this.port.postMessage({ type: 'error', message: String(error) });
            }
        };

        process(
            inputs: Float32Array[][],
            outputs: Float32Array[][],
            parameters?: Record<string, Float32Array>
        ): boolean {
            this.started = true;
            const notes = this.notes;
            for (let note = notes?.[this.nextNote]; note && note.frame <= currentFrame; note = notes?.[this.nextNote]) {
                if (note.frame < currentFrame) {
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
        this.port.onmessage = ({ data }: MessageEvent<RegisterOfflineFaust>) => {
            if (data.type !== 'register-offline-faust') {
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
