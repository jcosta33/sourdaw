import { IDBFactory } from 'fake-indexeddb';
import { vi } from 'vitest';

import { readSamplePeaks } from '#/utils/sampleOutline';

import { type PeaksWorkerRequest } from '../models/SamplePeaks';

export type DecodedSound = Pick<AudioBuffer, 'numberOfChannels' | 'getChannelData'>;

export function createSound(level: number): DecodedSound {
    const samples = new Float32Array(600).fill(level);
    return { numberOfChannels: 1, getChannelData: () => samples };
}

const handedOver: Transferable[] = [];

/** Every buffer given up to a worker since the platform was installed, which a real one takes from its owner. */
export function readHandedOverBuffers(): readonly Transferable[] {
    return handedOver;
}

class PeaksWorkerDouble {
    onmessage: ((event: { data: (number[] | null)[] }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;

    postMessage({ sounds, count }: PeaksWorkerRequest, transfer: readonly Transferable[]): void {
        handedOver.push(...transfer);
        const { signal } = new AbortController();
        const reading = Promise.all(sounds.map((channels) => readSamplePeaks(() => channels, count, signal)));
        void reading.then((data) => this.onmessage?.({ data }));
    }

    terminate(): void {}
}

/** The browser pieces jsdom lacks: an empty database, the peaks worker and the given decoder. */
export function installPeaksPlatform(decode: (bytes: ArrayBuffer) => Promise<DecodedSound>): void {
    handedOver.length = 0;
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('Worker', PeaksWorkerDouble);
    vi.stubGlobal(
        'OfflineAudioContext',
        class {
            decodeAudioData = decode;
        }
    );
}

/** A file of `size` bytes, so a decoder double can tell which one it was handed. */
export function createFile(size: number, lastModified: number): File {
    return { size, lastModified, arrayBuffer: () => Promise.resolve(new ArrayBuffer(size)) } as File;
}

export function createFolderHandle(files: ReadonlyMap<string, File>): FileSystemDirectoryHandle {
    return {
        getFileHandle: (name: string) => Promise.resolve({ getFile: () => Promise.resolve(files.get(name)) }),
    } as FileSystemDirectoryHandle;
}

type VisibilityCallback = (entries: { isIntersecting: boolean }[]) => void;

/** Nothing is in view until the test says so. A new observer is told where things stand, as a real one is. */
export function installVisibility(): { show: (isIntersecting: boolean) => void } {
    const watching = new Set<VisibilityCallback>();
    let isInView = false;
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            callback: VisibilityCallback;

            constructor(callback: VisibilityCallback) {
                this.callback = callback;
            }

            observe(): void {
                watching.add(this.callback);
                queueMicrotask(() => {
                    if (watching.has(this.callback)) {
                        this.callback([{ isIntersecting: isInView }]);
                    }
                });
            }

            disconnect(): void {
                watching.delete(this.callback);
            }
        }
    );
    return {
        show: (isIntersecting) => {
            isInView = isIntersecting;
            for (const callback of watching) {
                callback([{ isIntersecting }]);
            }
        },
    };
}
