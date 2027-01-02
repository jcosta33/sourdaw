import { createServer } from 'vite';

function readArg(flag: string): string | undefined {
    const index = process.argv.indexOf(flag);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

function installNodeDomShims(): void {
    const def = (key: string, value: unknown) =>
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    if (typeof globalThis.requestAnimationFrame === 'undefined') {
        def('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0));
        def('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    }
    const storage = new Map<string, string>();
    def('localStorage', {
        get length() {
            return storage.size;
        },
        clear: () => storage.clear(),
        getItem: (key: string) => storage.get(key) ?? null,
        key: (index: number) => [...storage.keys()][index] ?? null,
        removeItem: (key: string) => {
            storage.delete(key);
        },
        setItem: (key: string, value: string) => {
            storage.set(key, String(value));
        },
    });
    def('window', globalThis);
}

async function main(): Promise<void> {
    installNodeDomShims();
    const version = readArg('--release') ?? '0.1.0';
    const soundRecordReason =
        readArg('--reason') ?? 'Initial 0.1.0 versioned .sdaw golden project corpus and acoustic baselines';
    const server = await createServer({
        server: { middlewareMode: true },
        ssr: { noExternal: ['@grame/faustwasm'] },
        appType: 'custom',
        logLevel: 'silent',
    });
    try {
        const mod = (await server.ssrLoadModule(
            '/src/modules/AudioEngine/__tests__/versionedSdawCorpusBuilder.ts'
        )) as typeof import('./versionedSdawCorpusBuilder');
        const result = await mod.buildVersionedSdawRelease({ version, soundRecordReason });
        console.log(
            JSON.stringify(
                {
                    version: result.manifest.version,
                    releaseBytes: result.releaseBytes,
                    projects: result.manifest.projects.map((p) => ({
                        id: p.id,
                        integratedLufs: p.sound.integratedLufs,
                        truePeakDbtp: p.sound.truePeakDbtp,
                        perSecondDbfs: p.sound.perSecondDbfs,
                        perBandDbfs: p.sound.perBandDbfs,
                        warnings: result.warningsByProject[p.id],
                    })),
                },
                null,
                2
            )
        );
    } finally {
        await server.close();
    }
}

void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
