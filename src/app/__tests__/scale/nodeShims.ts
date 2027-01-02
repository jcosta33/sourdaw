import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

type SavedGlobal = { key: PropertyKey; existed: boolean; descriptor: PropertyDescriptor | undefined };

function saveAndSetGlobal(saved: SavedGlobal[], key: PropertyKey, value: unknown): void {
    saved.push({
        key,
        existed: Object.hasOwn(globalThis, key),
        descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
    });
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

function createMemoryStorage(): Storage {
    const entries = new Map<string, string>();
    return {
        get length() {
            return entries.size;
        },
        clear() {
            entries.clear();
        },
        getItem(key: string) {
            return entries.get(key) ?? null;
        },
        key(index: number) {
            return Array.from(entries.keys())[index] ?? null;
        },
        removeItem(key: string) {
            entries.delete(key);
        },
        setItem(key: string, value: string) {
            entries.set(key, String(value));
        },
    };
}

function createMemoryLockManager(): Pick<LockManager, 'request'> {
    const chains = new Map<string, Promise<void>>();
    const request: LockManager['request'] = async (
        name: string,
        optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
        maybeCallback?: LockGrantedCallback<unknown>
    ) => {
        const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
        const mode: LockMode =
            typeof optionsOrCallback === 'function' ? 'exclusive' : (optionsOrCallback.mode ?? 'exclusive');
        if (!callback) {
            throw new TypeError('Lock callback is required');
        }
        const previous = chains.get(name) ?? Promise.resolve();
        let releaseCurrent: () => void = () => {};
        const current = new Promise<void>((resolve) => {
            releaseCurrent = resolve;
        });
        chains.set(
            name,
            previous.then(() => current)
        );
        await previous;
        try {
            return await callback({ name, mode });
        } finally {
            releaseCurrent();
        }
    };
    return { request };
}

function createStubAudioParam(initialValue = 1) {
    const param = {
        value: initialValue,
        defaultValue: initialValue,
        minValue: -3.4e38,
        maxValue: 3.4e38,
        automationRate: 'a-rate' as AutomationRate,
        setValueAtTime: () => param,
        setTargetAtTime: () => param,
        linearRampToValueAtTime: () => param,
        exponentialRampToValueAtTime: () => param,
        setValueCurveAtTime: () => param,
        cancelScheduledValues: () => param,
        cancelAndHoldAtTime: () => param,
    };
    return param;
}

function createStubAudioNode() {
    const node = {
        channelCount: 2,
        channelCountMode: 'max' as ChannelCountMode,
        channelInterpretation: 'speakers' as ChannelInterpretation,
        numberOfInputs: 1,
        numberOfOutputs: 1,
        gain: createStubAudioParam(1),
        pan: createStubAudioParam(0),
        fftSize: 256,
        frequencyBinCount: 128,
        smoothingTimeConstant: 0.8,
        frequency: createStubAudioParam(440),
        Q: createStubAudioParam(1),
        detune: createStubAudioParam(0),
        delayTime: createStubAudioParam(0),
        threshold: createStubAudioParam(-24),
        knee: createStubAudioParam(30),
        ratio: createStubAudioParam(12),
        attack: createStubAudioParam(0.003),
        release: createStubAudioParam(0.25),
        offset: createStubAudioParam(0),
        curve: null as Float32Array | null,
        oversample: 'none' as OverSampleType,
        type: 'sine' as string,
        buffer: null as AudioBuffer | null,
        start: () => undefined,
        stop: () => undefined,
        connect: () => node,
        disconnect: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
        getByteFrequencyData: () => undefined,
        getByteTimeDomainData: () => undefined,
        getFloatFrequencyData: () => undefined,
        getFloatTimeDomainData: () => undefined,
    };
    return node;
}

function installNavigatorLocksShim(saved: SavedGlobal[]): (() => void) | null {
    const existingNavigator: unknown = Reflect.get(globalThis, 'navigator');
    if (typeof existingNavigator === 'object' && existingNavigator !== null) {
        const hadLocks = Object.hasOwn(existingNavigator, 'locks');
        const prevLocksDescriptor = Object.getOwnPropertyDescriptor(existingNavigator, 'locks');
        Object.defineProperty(existingNavigator, 'locks', {
            configurable: true,
            writable: true,
            value: createMemoryLockManager(),
        });
        return () => {
            if (!hadLocks) {
                Reflect.deleteProperty(existingNavigator, 'locks');
            } else if (prevLocksDescriptor) {
                Object.defineProperty(existingNavigator, 'locks', prevLocksDescriptor);
            }
        };
    }
    saveAndSetGlobal(saved, 'navigator', { locks: createMemoryLockManager() });
    return null;
}

class StubBaseAudioContext {
    readonly sampleRate: number;
    readonly currentTime = 0;
    readonly state: AudioContextState = 'running';
    readonly baseLatency = 0;
    readonly outputLatency = 0;
    readonly destination = { ...createStubAudioNode(), maxChannelCount: 2 };
    readonly audioWorklet = { addModule: () => Promise.resolve() };

    constructor(sampleRate: number) {
        this.sampleRate = sampleRate;
    }

    createGain = () => createStubAudioNode();
    createStereoPanner = () => createStubAudioNode();
    createAnalyser = () => ({ ...createStubAudioNode(), context: this });
    createWaveShaper = () => createStubAudioNode();
    createChannelSplitter = () => createStubAudioNode();
    createChannelMerger = () => createStubAudioNode();
    createBiquadFilter = () => createStubAudioNode();
    createDynamicsCompressor = () => createStubAudioNode();
    createDelay = () => createStubAudioNode();
    createConvolver = () => createStubAudioNode();
    createOscillator = () => createStubAudioNode();
    createConstantSource = () => createStubAudioNode();
    createBufferSource = () => createStubAudioNode();
    addEventListener = () => undefined;
    removeEventListener = () => undefined;
    close = () => Promise.resolve();
    resume = () => Promise.resolve();
    suspend = () => Promise.resolve();
}

function installAudioContextShims(saved: SavedGlobal[]): void {
    class StubOfflineAudioContext extends StubBaseAudioContext {
        constructor(_channels: number, _length: number, sampleRate: number) {
            super(sampleRate);
        }
    }

    class StubAudioContext extends StubBaseAudioContext {
        constructor(options?: AudioContextOptions) {
            super(options?.sampleRate ?? 48_000);
        }
    }

    saveAndSetGlobal(saved, 'OfflineAudioContext', StubOfflineAudioContext);

    // Pure Node runtimes without AudioWorkletNode must stay on the OfflineAudioContext fallback path;
    // test environments that install an incomplete AudioContext get the stub.
    const existingAudioContext: unknown = Reflect.get(globalThis, 'AudioContext');
    if (existingAudioContext !== undefined) {
        saveAndSetGlobal(saved, 'AudioContext', StubAudioContext);
    }
}

export function installNodeRuntimeShims(): () => void {
    const saved: SavedGlobal[] = [];
    saveAndSetGlobal(saved, 'indexedDB', new IDBFactory());
    saveAndSetGlobal(saved, 'IDBKeyRange', IDBKeyRange);
    if (Object.getOwnPropertyDescriptor(globalThis, 'localStorage') === undefined) {
        saveAndSetGlobal(saved, 'localStorage', createMemoryStorage());
    }
    if (Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage') === undefined) {
        saveAndSetGlobal(saved, 'sessionStorage', createMemoryStorage());
    }
    const restoreLocks = installNavigatorLocksShim(saved);
    installAudioContextShims(saved);

    return () => {
        if (restoreLocks) {
            restoreLocks();
        }
        for (let index = saved.length - 1; index >= 0; index -= 1) {
            const entry = saved[index];
            if (!entry) {
                continue;
            }
            if (!entry.existed) {
                Reflect.deleteProperty(globalThis, entry.key);
            } else if (entry.descriptor) {
                Object.defineProperty(globalThis, entry.key, entry.descriptor);
            }
        }
    };
}
