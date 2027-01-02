import { dirname, join, resolve } from 'node:path';

import { app, shell, type BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';

import { parseDetachedPanelFrameName, type DetachedPanelId } from './detachedPanelBounds.js';
import { runIsolationProbe } from './isolationProbe.js';
import { decideWindowOpen } from './security.js';

import type { DetachedChildWindowLike } from './detachedPanelWindows.js';

export type DetachedPanelWindowPolicyTarget = {
    readonly getWindowOpenOptions: (panelId: DetachedPanelId) => BrowserWindowConstructorOptions;
    readonly registerChildWindow: (panelId: DetachedPanelId, childWindow: DetachedChildWindowLike) => void;
};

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
    readonly detachedPanelWindows?: DetachedPanelWindowPolicyTarget;
};

export const attachWebContentsPolicy = (
    window: BrowserWindow,
    { isAllowedNavigation, isDevShell, probeExitMs, detachedPanelWindows }: WebContentsPolicyInput
): void => {
    window.webContents.on('will-navigate', (event, url) => {
        if (!isAllowedNavigation(url)) {
            event.preventDefault();
            console.warn(`[shell] blocked navigation to ${url}`);
        }
    });

    // A DAW window is the session. Nothing gets to open a second one except
    // explicitly allowlisted detached panel windows, and an external link goes
    // to the user's browser rather than an Electron window that would inherit
    // this origin.
    window.webContents.setWindowOpenHandler(({ url, frameName }) => {
        const decision = decideWindowOpen(url, frameName);
        if (decision.action === 'allow') {
            if (detachedPanelWindows !== undefined) {
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: detachedPanelWindows.getWindowOpenOptions(decision.detachedPanelId),
                };
            }
            console.warn(`[shell] blocked detached panel target without manager: ${url}`);
            return { action: 'deny' };
        }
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

    window.webContents.on('did-create-window', (childWindow, details) => {
        const panelId = parseDetachedPanelFrameName(details.frameName);
        if (panelId !== null && detachedPanelWindows !== undefined) {
            detachedPanelWindows.registerChildWindow(panelId, childWindow);
            return;
        }
        if (!childWindow.isDestroyed()) {
            childWindow.destroy();
        }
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
