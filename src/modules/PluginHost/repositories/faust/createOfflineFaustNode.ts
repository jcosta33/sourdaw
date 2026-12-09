import {
    FaustPolyAudioWorkletNode,
    type FaustPolyAudioWorkletProcessorOptions,
    FaustPolyDspGenerator,
    SoundfileReader,
} from '@grame/faustwasm';

import { OFFLINE_FAUST_REGISTER, type RegisterOfflineFaust } from '#/infra/audioWorklet/offlineFaustMessages';
import { markOfflineFaustNoteTarget } from '#/infra/audioWorklet/offlineFaustNoteTargets';
import { requestWorkletReady } from '#/infra/audioWorklet/requestWorkletReady';

import { createOfflineFaustRegistrar } from '../../engine/createOfflineFaustRegistrar';

const processorNames = new WeakMap<OfflineAudioContext, WeakMap<FaustPolyDspGenerator, Promise<string>>>();
let nextProcessorId = 0;

async function addWorkletScript(context: OfflineAudioContext, source: string): Promise<void> {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
        await context.audioWorklet.addModule(url);
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function registerOfflineFaust(context: OfflineAudioContext, request: RegisterOfflineFaust): Promise<string> {
    const registrar = await createOfflineFaustRegistrar(context);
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

async function loadFactorySoundfiles(
    factory: NonNullable<FaustPolyDspGenerator['voiceFactory']>,
    context: OfflineAudioContext
) {
    // Read one factory's metadata so its soundfiles keep their own search URLs.
    const metadataReader = new FaustPolyDspGenerator();
    metadataReader.voiceFactory = factory;
    const metadata = metadataReader.getMeta();
    const soundfiles = await SoundfileReader.loadSoundfiles(metadata, factory.soundfiles, context);
    return {
        factory: { ...factory, soundfiles },
        sampleSize: metadata.compile_options.includes('-double') ? 8 : 4,
    };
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
    const voice = await loadFactorySoundfiles(voiceFactory, context);
    let effect: FaustPolyAudioWorkletProcessorOptions['effectFactory'];
    if (effectFactory) {
        effect = (await loadFactorySoundfiles(effectFactory, context)).factory;
    }
    const node = new FaustPolyAudioWorkletNode(context, {
        processorOptions: {
            name,
            voiceFactory: voice.factory,
            effectFactory: effect,
            mixerModule,
            voices,
            sampleSize: voice.sampleSize,
        },
    });
    // Report offline processor errors through the export lifecycle.
    const worklet: AudioWorkletNode = node;
    worklet.onprocessorerror = null;
    markOfflineFaustNoteTarget(node);
    return node;
}
