import {
    OFFLINE_FAUST_MONO_RUNTIME,
    OFFLINE_FAUST_REGISTRAR,
    OFFLINE_FAUST_RUNTIME,
} from '#/infra/audioWorklet/offlineFaustMessages';

import processorUrl from '../worklets/offlineFaustProcessor.ts?worker&url';

const runtimeModules = new WeakMap<OfflineAudioContext, Promise<void>>();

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

async function loadOfflineFaustRuntime(context: OfflineAudioContext): Promise<void> {
    // Serving Faust as an ordinary Vite module injects its browser client for
    // variable imports. The worklet needs the pinned ESM without that client.
    const { default: moduleSource } = await import('@grame/faustwasm/dist/esm/index.js?raw');
    const vendor = URL.createObjectURL(new Blob([moduleSource], { type: 'text/javascript' }));
    const registrar = new URL(processorUrl, location.href).href;
    try {
        const script = `
            import { FaustMonoDspGenerator, FaustPolyDspGenerator } from ${JSON.stringify(vendor)};
            import ${JSON.stringify(registrar)};
            Object.defineProperty(globalThis, ${JSON.stringify(OFFLINE_FAUST_RUNTIME)}, { value: FaustPolyDspGenerator });
            Object.defineProperty(globalThis, ${JSON.stringify(OFFLINE_FAUST_MONO_RUNTIME)}, { value: FaustMonoDspGenerator });
        `;
        const bootstrap = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
        try {
            await context.audioWorklet.addModule(bootstrap);
        } finally {
            URL.revokeObjectURL(bootstrap);
        }
    } finally {
        URL.revokeObjectURL(vendor);
    }
}

export async function createOfflineFaustRegistrar(context: OfflineAudioContext): Promise<AudioWorkletNode> {
    await ensureOfflineFaustRuntime(context);
    return new AudioWorkletNode(context, OFFLINE_FAUST_REGISTRAR, { numberOfInputs: 0 });
}
