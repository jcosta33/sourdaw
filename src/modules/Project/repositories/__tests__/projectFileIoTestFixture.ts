import { vi } from 'vitest';

type DesktopBridgeModule = typeof import('#/utils/desktopBridge');
type DesktopRuntimeModule = typeof import('#/utils/desktopRuntime');

export type ProjectFileIoNativeWrite = {
    readonly bytes: Uint8Array;
    readonly path: string;
};

type PendingExport = {
    readonly path: string;
    readonly chunks: Uint8Array[];
    sealed: boolean;
};

const projectFileIoFixture = vi.hoisted(() => {
    const nativeWrites: ProjectFileIoNativeWrite[] = [];
    const pendingExports = new Map<string, PendingExport>();
    let nextTokenId = 1;
    return {
        desktop: false,
        desktopSaveDialog: vi.fn<DesktopBridgeModule['desktopSaveDialog']>(),
        nativeWrites,
        pendingExports,
        beginExportFile: vi.fn<DesktopBridgeModule['beginExportFile']>(async (path) => {
            const token = `export-token-${String(nextTokenId++)}`;
            pendingExports.set(token, { path, chunks: [], sealed: false });
            return token;
        }),
        appendExportFile: vi.fn<DesktopBridgeModule['appendExportFile']>(async (token, bytes) => {
            const pending = pendingExports.get(token);
            if (!pending || pending.sealed) {
                throw new Error(`Invalid export token for append: ${token}`);
            }
            pending.chunks.push(bytes.slice());
        }),
        sealExportFile: vi.fn<DesktopBridgeModule['sealExportFile']>(async (token) => {
            const pending = pendingExports.get(token);
            if (!pending) {
                throw new Error(`Invalid export token for seal: ${token}`);
            }
            pending.sealed = true;
        }),
        commitExportFiles: vi.fn<DesktopBridgeModule['commitExportFiles']>(async (tokens) => {
            for (const token of tokens) {
                const pending = pendingExports.get(token);
                if (!pending || !pending.sealed) {
                    throw new Error(`Invalid export token for commit: ${token}`);
                }
                const total = pending.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
                const merged = new Uint8Array(total);
                let offset = 0;
                for (const chunk of pending.chunks) {
                    merged.set(chunk, offset);
                    offset += chunk.byteLength;
                }
                nativeWrites.push({ path: pending.path, bytes: merged });
                pendingExports.delete(token);
            }
        }),
        abortExportFiles: vi.fn<DesktopBridgeModule['abortExportFiles']>(async (tokens) => {
            for (const token of tokens) {
                pendingExports.delete(token);
            }
        }),
        writeFileBytes: vi.fn<DesktopBridgeModule['writeFileBytes']>(({ bytes, path }) => {
            nativeWrites.push({ bytes, path });
            return Promise.resolve();
        }),
    };
});

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<DesktopBridgeModule>()),
    desktopSaveDialog: projectFileIoFixture.desktopSaveDialog,
    isDesktopRuntime: () => projectFileIoFixture.desktop,
    beginExportFile: projectFileIoFixture.beginExportFile,
    appendExportFile: projectFileIoFixture.appendExportFile,
    sealExportFile: projectFileIoFixture.sealExportFile,
    commitExportFiles: projectFileIoFixture.commitExportFiles,
    abortExportFiles: projectFileIoFixture.abortExportFiles,
    writeFileBytes: projectFileIoFixture.writeFileBytes,
}));

vi.mock('#/utils/desktopRuntime', async (importOriginal) => ({
    ...(await importOriginal<DesktopRuntimeModule>()),
    isDesktopRuntime: () => projectFileIoFixture.desktop,
}));

export function resetProjectFileIoFixture(): void {
    projectFileIoFixture.desktop = false;
    projectFileIoFixture.desktopSaveDialog.mockReset();
    projectFileIoFixture.beginExportFile.mockClear();
    projectFileIoFixture.appendExportFile.mockClear();
    projectFileIoFixture.sealExportFile.mockClear();
    projectFileIoFixture.commitExportFiles.mockClear();
    projectFileIoFixture.abortExportFiles.mockClear();
    projectFileIoFixture.writeFileBytes.mockClear();
    projectFileIoFixture.nativeWrites.length = 0;
    projectFileIoFixture.pendingExports.clear();
}

export function setProjectFileIoDesktopRuntime(desktop: boolean): void {
    projectFileIoFixture.desktop = desktop;
}

export function queueProjectFileIoSaveDialog(result: Promise<string | null>): void {
    projectFileIoFixture.desktopSaveDialog.mockReturnValueOnce(result);
}

export function getProjectFileIoSaveDialogCallCount(): number {
    return projectFileIoFixture.desktopSaveDialog.mock.calls.length;
}

export function getProjectFileIoNativeWrites(): readonly ProjectFileIoNativeWrite[] {
    return projectFileIoFixture.nativeWrites;
}
