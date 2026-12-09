import {
    type FaustDspMeta,
    FaustPolyAudioWorkletNode,
    type FaustPolyDspGenerator,
    SoundfileReader,
} from '@grame/faustwasm';

import {
    OFFLINE_FAUST_REGISTRAR,
    OFFLINE_FAUST_REGISTER,
    OFFLINE_FAUST_RUNTIME,
    type RegisterOfflineFaust,
} from '#/infra/audioWorklet/offlineFaustMessages';
import { markOfflineFaustNoteTarget } from '#/infra/audioWorklet/offlineFaustNoteTargets';
import { requestWorkletReady } from '#/infra/audioWorklet/requestWorkletReady';

import processorUrl from '../worklets/offlineFaustProcessor.ts?worker&url';

const runtimeModules = new WeakMap<OfflineAudioContext, Promise<void>>();
const processorNames = new WeakMap<OfflineAudioContext, WeakMap<FaustPolyDspGenerator, Promise<string>>>();
let nextProcessorId = 0;

function ensureOfflineFaustRuntime(context: OfflineAudioContext): Promise<void> {
    const existing = runtimeModules.get(context);
    if (existing) {
        return existing;
    }
    const loading = loadOfflineFaustRuntime(context);
    runtimeModules.set(context, loading);
    void loading.catch(() => runtimeModules.delete(context));
    return loading;
}

async function addWorkletScript(context: OfflineAudioContext, source: string): Promise<void> {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
        await context.audioWorklet.addModule(url);
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function loadOfflineFaustRuntime(context: OfflineAudioContext): Promise<void> {
    // Serving Faust as an ordinary Vite module injects its browser client for
    // variable imports. The worklet needs the pinned ESM without that client.
    const { default: moduleSource } = await import('@grame/faustwasm/dist/esm/index.js?raw');
    const vendor = URL.createObjectURL(new Blob([moduleSource], { type: 'text/javascript' }));
    const registrar = new URL(processorUrl, location.href).href;
    try {
        await addWorkletScript(
            context,
            `
            import { FaustPolyDspGenerator } from ${JSON.stringify(vendor)};
            import ${JSON.stringify(registrar)};
            Object.defineProperty(globalThis, ${JSON.stringify(OFFLINE_FAUST_RUNTIME)}, { value: FaustPolyDspGenerator });
        `
        );
    } finally {
        URL.revokeObjectURL(vendor);
    }
}

async function registerOfflineFaust(context: OfflineAudioContext, request: RegisterOfflineFaust): Promise<string> {
    await ensureOfflineFaustRuntime(context);
    const registrar = new AudioWorkletNode(context, OFFLINE_FAUST_REGISTRAR, { numberOfInputs: 0 });
    try {
        await requestWorkletReady(registrar, request, `Faust offline registration (${request.dspName})`);
    } finally {
        registrar.port.close();
    }
    // Processor descriptors reach the main thread through the addModule
    // registration path. The port reply only attests that the class exists.
    await addWorkletScript(
        context,
        `globalThis[${JSON.stringify(OFFLINE_FAUST_REGISTER)}](${JSON.stringify(request.processorName)});`
    );
    return request.processorName;
}

function getProcessorName(
    context: OfflineAudioContext,
    generator: FaustPolyDspGenerator,
    voiceFactory: NonNullable<FaustPolyDspGenerator['voiceFactory']>
): Promise<string> {
    let names = processorNames.get(context);
    if (names === undefined) {
        names = new WeakMap();
        processorNames.set(context, names);
    }
    const registered = names.get(generator);
    if (registered) {
        return registered;
    }
    const pending = registerOfflineFaust(context, {
        type: 'register-offline-faust',
        processorName: `sourdaw-offline-faust-${nextProcessorId++}`,
        dspName: generator.name,
        voiceFactory: { json: voiceFactory.json, module: voiceFactory.module },
        effectFactory: generator.effectFactory && {
            json: generator.effectFactory.json,
            module: generator.effectFactory.module,
        },
    });
    void pending.catch(() => names.delete(generator));
    names.set(generator, pending);
    return pending;
}

export async function createOfflineFaustNode(
    context: OfflineAudioContext,
    generator: FaustPolyDspGenerator,
    voices: number
): Promise<FaustPolyAudioWorkletNode> {
    const { voiceFactory, effectFactory, mixerModule } = generator;
    if (!voiceFactory) {
        throw new Error('Faust polyphonic voice factory is missing');
    }

    const name = await getProcessorName(context, generator, voiceFactory);
    const voiceMeta = JSON.parse(voiceFactory.json) as FaustDspMeta;
    const soundfiles = await SoundfileReader.loadSoundfiles(voiceMeta, voiceFactory.soundfiles ?? {}, context);
    const effectSoundfiles = effectFactory
        ? await SoundfileReader.loadSoundfiles(
              JSON.parse(effectFactory.json) as FaustDspMeta,
              effectFactory.soundfiles ?? {},
              context
          )
        : undefined;
    const node = new FaustPolyAudioWorkletNode(context, {
        processorOptions: {
            name,
            voiceFactory: { ...voiceFactory, soundfiles },
            effectFactory: effectFactory ? { ...effectFactory, soundfiles: effectSoundfiles } : undefined,
            mixerModule,
            voices,
            sampleSize: voiceMeta.compile_options.includes('-double') ? 8 : 4,
        },
    });
    // Report offline processor errors through the export lifecycle.
    const worklet: AudioWorkletNode = node;
    worklet.onprocessorerror = null;
    markOfflineFaustNoteTarget(node);
    return node;
}
