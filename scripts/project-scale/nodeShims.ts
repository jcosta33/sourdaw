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
        chains.set(name, previous.then(() => current));
        await previous;
        try {
            return await callback({ name, mode });
        } finally {
            releaseCurrent();
        }
    };
    return { request };
}

function createStubAudioParam(initialValue = 1): AudioParam {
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
    return param as unknown as AudioParam;
}

function createStubAudioNode(): AudioNode {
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
    return node as unknown as AudioNode;
}

export function installNodeRuntimeShims(): () => void {
    const saved: SavedGlobal[] = [];
    saveAndSetGlobal(saved, 'indexedDB', new IDBFactory());
    saveAndSetGlobal(saved, 'IDBKeyRange', IDBKeyRange);
    const existingLocalStorage: unknown = Reflect.get(globalThis, 'localStorage');
    if (existingLocalStorage === undefined) {
        saveAndSetGlobal(saved, 'localStorage', createMemoryStorage());
    }
    const existingSessionStorage: unknown = Reflect.get(globalThis, 'sessionStorage');
    if (existingSessionStorage === undefined) {
        saveAndSetGlobal(saved, 'sessionStorage', createMemoryStorage());
    }
    const existingNavigator: unknown = Reflect.get(globalThis, 'navigator');
    let restoreLocks: (() => void) | null = null;
    if (typeof existingNavigator === 'object' && existingNavigator !== null) {
        const hadLocks = Object.hasOwn(existingNavigator, 'locks');
        const prevLocksDescriptor = Object.getOwnPropertyDescriptor(existingNavigator, 'locks');
        Object.defineProperty(existingNavigator, 'locks', {
            configurable: true,
            writable: true,
            value: createMemoryLockManager(),
        });
        restoreLocks = () => {
            if (!hadLocks) {
                Reflect.deleteProperty(existingNavigator, 'locks');
            } else if (prevLocksDescriptor) {
                Object.defineProperty(existingNavigator, 'locks', prevLocksDescriptor);
            }
        };
    } else {
        saveAndSetGlobal(saved, 'navigator', { locks: createMemoryLockManager() });
    }
    const existingOfflineAudioContext: unknown = Reflect.get(globalThis, 'OfflineAudioContext');
    if (existingOfflineAudioContext === undefined) {
        class StubOfflineAudioContext {
            readonly sampleRate: number;
            readonly currentTime = 0;
            readonly destination = createStubAudioNode();
            constructor(_channels: number, _length: number, sampleRate: number) {
                this.sampleRate = sampleRate;
            }
            createGain = () => createStubAudioNode();
            createStereoPanner = () => createStubAudioNode();
            createAnalyser = () => createStubAudioNode();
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
        }
        saveAndSetGlobal(saved, 'OfflineAudioContext', StubOfflineAudioContext);
    }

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
