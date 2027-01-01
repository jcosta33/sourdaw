import {
    FaustMonoAudioWorkletNode,
    type FaustDspMeta,
    type FaustMonoDspGenerator,
    SoundfileReader,
} from '@grame/faustwasm';

import { OFFLINE_FAUST_REGISTER, type RegisterOfflineFaustMono } from '#/infra/audioWorklet/offlineFaustMessages';
import { requestWorkletReady } from '#/infra/audioWorklet/requestWorkletReady';

import { createOfflineFaustRegistrar } from '../../engine/createOfflineFaustRegistrar';

type MonoFactory = NonNullable<FaustMonoDspGenerator['factory']>;

const processorNames = new WeakMap<OfflineAudioContext, WeakMap<FaustMonoDspGenerator, Promise<string>>>();
let nextProcessorId = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasDspMetaStrings(value: Record<string, unknown>): boolean {
    return (
        typeof value.name === 'string' &&
        typeof value.filename === 'string' &&
        typeof value.compile_options === 'string' &&
        typeof value.version === 'string'
    );
}

function isDspMeta(value: unknown): value is FaustDspMeta {
    if (!isRecord(value) || !hasDspMetaStrings(value)) {
        return false;
    }
    return (
        typeof value.inputs === 'number' &&
        typeof value.outputs === 'number' &&
        typeof value.size === 'number' &&
        Array.isArray(value.include_pathnames) &&
        Array.isArray(value.library_list) &&
        Array.isArray(value.meta) &&
        Array.isArray(value.ui)
    );
}

function readDspMeta(json: string): FaustDspMeta {
    const metadata: unknown = JSON.parse(json);
    if (!isDspMeta(metadata)) {
        throw new Error('Invalid Faust mono factory metadata');
    }
    return metadata;
}

async function addWorkletScript(context: OfflineAudioContext, source: string): Promise<void> {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
        await context.audioWorklet.addModule(url);
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function registerOfflineFaustEffect(
    context: OfflineAudioContext,
    request: RegisterOfflineFaustMono
): Promise<string> {
    const registrar = await createOfflineFaustRegistrar(context);
    try {
        await requestWorkletReady(registrar, request, `Faust offline effect registration (${request.dspName})`);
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
    generator: FaustMonoDspGenerator,
    factory: MonoFactory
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
    const pending = registerOfflineFaustEffect(context, {
        type: 'register-offline-faust-mono',
        processorName: `sourdaw-offline-faust-effect-${nextProcessorId++}`,
        dspName: generator.name,
        factory: { json: factory.json, module: factory.module },
    });
    void pending.catch(() => names.delete(generator));
    names.set(generator, pending);
    return pending;
}

async function loadFactorySoundfiles(factory: MonoFactory, context: OfflineAudioContext) {
    const metadata = readDspMeta(factory.json);
    const soundfiles = await SoundfileReader.loadSoundfiles(metadata, factory.soundfiles, context);
    return {
        factory: { ...factory, soundfiles },
        sampleSize: metadata.compile_options.includes('-double') ? 8 : 4,
    };
}

/**
 * Create a Faust mono effect worklet node for an OfflineAudioContext using the
 * silent-bus wrapper so tails keep computing after the last clip source ends.
 * Mono effects are never marked as note targets.
 */
export async function createOfflineFaustEffectNode(
    context: OfflineAudioContext,
    generator: FaustMonoDspGenerator
): Promise<FaustMonoAudioWorkletNode> {
    const factory = generator.factory;
    if (!factory) {
        throw new Error('Faust mono factory is missing');
    }

    const name = await getProcessorName(context, generator, factory);
    const loaded = await loadFactorySoundfiles(factory, context);
    return new FaustMonoAudioWorkletNode(context, {
        processorOptions: {
            name,
            factory: loaded.factory,
            sampleSize: loaded.sampleSize,
        },
    });
}
