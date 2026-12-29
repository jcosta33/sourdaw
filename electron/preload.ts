/**
 * The preload entry point.
 *
 * This one is not emitted by `tsc`. The window uses `sandbox: true`, and
 * Electron's sandboxed preload gets a polyfilled `require` that resolves only
 * `electron`. A relative import of a sibling file is not resolvable, so a
 * sandboxed preload has to be a single bundled CommonJS file. The bundler
 * produces it and the main process loads that artifact by name.
 *
 * The file holds no behaviour of its own. `createSourdawBridge` builds the
 * object and this only hands it across the context boundary, so the bridge
 * stays testable against a fake `ipcRenderer` instead of a booted Electron.
 */
import { contextBridge, ipcRenderer, webFrame } from 'electron';

import { createSourdawBridge } from './bridge.js';

import type { SourdawBridge } from './channels.js';

const sourdawBridge: SourdawBridge = createSourdawBridge(ipcRenderer, undefined, undefined, undefined, (factor) =>
    webFrame.setZoomFactor(factor)
);

contextBridge.exposeInMainWorld('sourdaw', sourdawBridge);
