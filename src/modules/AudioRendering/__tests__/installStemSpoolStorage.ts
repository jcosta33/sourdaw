import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

/**
 * The OPFS root, `navigator.storage.estimate` and Web Locks a stem export needs. Files live on disk, as
 * they do in the platform, so a spooled stem is not held in the heap a memory spec measures.
 */
export function installStemSpoolStorage() {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-stem-spool-'));
    const names = new Set<string>();
    const controls: {
        estimate: (() => Promise<StorageEstimate>) | undefined;
        refuseWrites: boolean;
        refuseDirectory: boolean;
        /** Files the platform will not remove. */
        stuck: string[];
    } = {
        estimate: async () => ({ quota: 2 ** 40, usage: 0 }),
        refuseWrites: false,
        refuseDirectory: false,
        stuck: [],
    };
    const reads: string[] = [];
    const created: string[] = [];
    const locks = createControlledLockManager();
    const pathOf = (name: string) => join(directory, name);

    const createWritable = async (name: string) => {
        const file = openSync(pathOf(name), 'w');
        let open = true;
        const release = () => {
            if (open) {
                open = false;
                closeSync(file);
            }
        };
        return {
            write: async (data: Float32Array) => {
                if (controls.refuseWrites) {
                    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
                }
                writeSync(file, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            },
            close: async () => release(),
            abort: async () => release(),
        };
    };

    const getFile = async (name: string) => ({
        size: statSync(pathOf(name)).size,
        slice: (start: number, end: number) => ({
            arrayBuffer: async () => {
                reads.push(name);
                const buffer = new ArrayBuffer(end - start);
                const file = openSync(pathOf(name), 'r');
                try {
                    readSync(file, new Uint8Array(buffer), 0, end - start, start);
                } finally {
                    closeSync(file);
                }
                return buffer;
            },
        }),
    });

    const root = {
        getFileHandle: async (name: string, options?: FileSystemGetFileOptions) => {
            if (!names.has(name)) {
                if (!options?.create) {
                    throw new DOMException(`${name} was not found.`, 'NotFoundError');
                }
                names.add(name);
                created.push(name);
                writeFileSync(pathOf(name), new Uint8Array());
            }
            return { createWritable: () => createWritable(name), getFile: () => getFile(name) };
        },
        removeEntry: async (name: string) => {
            if (controls.stuck.includes(name)) {
                throw new DOMException(`${name} is in use.`, 'NoModificationAllowedError');
            }
            if (!names.delete(name)) {
                throw new DOMException(`${name} was not found.`, 'NotFoundError');
            }
            rmSync(pathOf(name));
        },
        async *keys() {
            yield* [...names];
        },
    };

    const storage = {
        getDirectory: async () => {
            if (controls.refuseDirectory) {
                throw new DOMException('Storage is not available here.', 'SecurityError');
            }
            return root;
        },
        get estimate() {
            return controls.estimate;
        },
    };
    const previous = new Map(
        (['storage', 'locks'] as const).map((key) => [key, Object.getOwnPropertyDescriptor(navigator, key)])
    );
    // Enumerable, so a spec that stubs `navigator` with a spread copy keeps them.
    Object.defineProperty(navigator, 'storage', { configurable: true, enumerable: true, value: storage });
    Object.defineProperty(navigator, 'locks', { configurable: true, enumerable: true, value: locks.locks });

    return {
        controls,
        locks,
        /** Every file name ever created, and every slice read, in order. */
        created,
        reads,
        files: (): string[] => [...names],
        seed: async (name: string) => {
            await root.getFileHandle(name, { create: true });
        },
        /** The site's data cleared under a running export. */
        clear: () => {
            for (const name of names) {
                rmSync(pathOf(name));
            }
            names.clear();
        },
        restore: () => {
            for (const [key, descriptor] of previous) {
                if (descriptor) {
                    Object.defineProperty(navigator, key, descriptor);
                } else {
                    Reflect.deleteProperty(navigator, key);
                }
            }
            rmSync(directory, { recursive: true, force: true });
        },
    };
}
