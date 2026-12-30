import { expect } from './e2eTest';

import type { Page } from '@playwright/test';

export async function grantProjectFolder(page: Page, folder: string): Promise<void> {
    await page.evaluate(() => {
        const target = document.createElement('div');
        target.id = 'folder-drop';
        target.dataset.status = 'waiting';
        target.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:white';
        target.ondragover = (event) => event.preventDefault();
        target.ondrop = (event) => {
            event.preventDefault();
            void (async () => {
                const canGetFileSystemHandle = (
                    candidate: DataTransferItem
                ): candidate is DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle | null> } =>
                    'getAsFileSystemHandle' in candidate && typeof candidate.getAsFileSystemHandle === 'function';
                const item = Array.from(event.dataTransfer?.items ?? []).find((candidate) => candidate.kind === 'file');
                if (!item || !canGetFileSystemHandle(item)) {
                    throw new Error('Dropped folder handle is unavailable');
                }
                const handle = await item.getAsFileSystemHandle();
                if (!handle || handle.kind !== 'directory') {
                    throw new Error('Missing folder handle');
                }
                Object.defineProperty(window, 'showDirectoryPicker', {
                    configurable: true,
                    value: () => Promise.resolve(handle),
                });
                target.dataset.status = 'captured';
            })().catch(() => {
                target.dataset.status = 'failed';
            });
        };
        document.body.append(target);
    });
    const session = await page.context().newCDPSession(page);
    try {
        const data = { items: [], files: [folder], dragOperationsMask: 1 };
        for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
            await session.send('Input.dispatchDragEvent', { type, x: 80, y: 80, data });
        }
        await expect(page.locator('#folder-drop')).toHaveAttribute('data-status', 'captured');
    } finally {
        await session.detach();
    }
    const permission = await page.evaluate(async () => {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const read = await handle.queryPermission({ mode: 'read' });
        let write = await handle.queryPermission({ mode: 'readwrite' });
        if (write !== 'granted') {
            write = await handle.requestPermission({ mode: 'readwrite' });
        }
        return { read, write };
    });
    expect(permission).toEqual({ read: 'granted', write: 'granted' });
    await page.locator('#folder-drop').evaluate((element) => element.remove());
}
