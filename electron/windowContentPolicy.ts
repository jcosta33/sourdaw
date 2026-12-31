import { dirname, join, resolve } from 'node:path';

import { app, shell, type BrowserWindow } from 'electron';

import { runIsolationProbe } from './isolationProbe.js';
import { decideWindowOpen } from './security.js';

const legalDocumentsRoot = (): string => {
    if (app.isPackaged) {
        return join(process.resourcesPath, 'legal');
    }
    return resolve(dirname(import.meta.dirname), '..', 'public', 'legal');
};

export type WebContentsPolicyInput = {
    readonly isAllowedNavigation: (url: string) => boolean;
    readonly isDevShell: boolean;
    readonly probeExitMs: number;
};

export const attachWebContentsPolicy = (
    window: BrowserWindow,
    { isAllowedNavigation, isDevShell, probeExitMs }: WebContentsPolicyInput
): void => {
    window.webContents.on('will-navigate', (event, url) => {
        if (!isAllowedNavigation(url)) {
            event.preventDefault();
            console.warn(`[shell] blocked navigation to ${url}`);
        }
    });

    // A DAW window is the session. Nothing gets to open a second one, and an
    // external link goes to the user's browser rather than an Electron window
    // that would inherit this origin.
    window.webContents.setWindowOpenHandler(({ url }) => {
        const decision = decideWindowOpen(url);
        if (decision.legalDocument !== undefined) {
            const legalRoot = legalDocumentsRoot();
            void shell.openPath(join(legalRoot, decision.legalDocument)).then((error) => {
                if (error !== '') {
                    console.warn(`[shell] failed to open legal document: ${error}`);
                }
                return undefined;
            });
        } else if (decision.openExternally) {
            void shell.openExternal(url);
        } else {
            console.warn(`[shell] blocked window-open target: ${url}`);
        }
        return { action: decision.action };
    });

    if (isDevShell) {
        window.webContents.on('console-message', (details) => {
            console.log(`[renderer:${details.level}] ${details.message} (${details.sourceId}:${details.lineNumber})`);
        });
        window.webContents.on('did-finish-load', () => {
            void runIsolationProbe(window, probeExitMs);
        });
    }
};
