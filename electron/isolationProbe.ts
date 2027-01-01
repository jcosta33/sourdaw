import { app, type BrowserWindow } from 'electron';

/**
 * Dev-only proof that the origin is cross-origin isolated, carrying the policy
 * headers, and resolving the renderer's root-absolute asset URLs.
 *
 * Read from the renderer, not from the handler that wrote them: a header the
 * browser rejected or a policy Chromium refused to apply would still look
 * correct on the sending side. The asset probes matter because the web build
 * addresses its wasm and its worklet processors as root-absolute paths, which
 * only resolve on an origin with a path root — under `file://` they would 404
 * and the audio graph would never start.
 *
 * A 200 is not enough for either asset class. `WebAssembly` streaming refuses
 * anything whose Content-Type is not exactly `application/wasm`, and
 * `audioWorklet.addModule` refuses a response that is not a JavaScript MIME
 * type — a protocol handler that served both as `text/plain` would pass a
 * status check and still leave the DAW with no DSP. So the probe asserts the
 * types and then actually performs both loads, which is the only check that
 * cannot pass while blind to the thing it names.
 */
export const runIsolationProbe = async (window: BrowserWindow, probeExitMs: number): Promise<void> => {
    const probe = `(async () => {
        const response = await fetch(location.href, { cache: 'no-store' });
        const probeAsset = async (path) => {
            try {
                const assetResponse = await fetch(path, { cache: 'no-store' });
                return {
                    status: assetResponse.status,
                    contentType: assetResponse.headers.get('content-type'),
                };
            } catch (error) {
                return { status: String(error), contentType: null };
            }
        };
        const compileWasm = async (path) => {
            try {
                await WebAssembly.compileStreaming(fetch(path, { cache: 'no-store' }));
                return 'compiled';
            } catch (error) {
                return String(error);
            }
        };
        const addWorklet = async (path) => {
            let context;
            try {
                context = new OfflineAudioContext({ length: 128, sampleRate: 48000 });
                await context.audioWorklet.addModule(path);
                return 'added';
            } catch (error) {
                return String(error);
            }
        };
        return JSON.stringify({
            url: location.href,
            status: response.status,
            'cross-origin-opener-policy': response.headers.get('cross-origin-opener-policy'),
            'cross-origin-embedder-policy': response.headers.get('cross-origin-embedder-policy'),
            'cross-origin-resource-policy': response.headers.get('cross-origin-resource-policy'),
            'content-security-policy': response.headers.get('content-security-policy'),
            crossOriginIsolated: globalThis.crossOriginIsolated,
            sharedArrayBuffer: typeof SharedArrayBuffer,
            assets: {
                '/wasm/manifest.json': await probeAsset('/wasm/manifest.json'),
                '/wasm/daw-dsp/daw_dsp_bg.wasm': await probeAsset('/wasm/daw-dsp/daw_dsp_bg.wasm'),
                '/audio/worklets/sidechain-compressor-processor.js': await probeAsset('/audio/worklets/sidechain-compressor-processor.js'),
            },
            loads: {
                'WebAssembly.compileStreaming': await compileWasm('/wasm/daw-dsp/daw_dsp_bg.wasm'),
                'audioWorklet.addModule': await addWorklet('/audio/worklets/sidechain-compressor-processor.js'),
            },
        });
    })()`;

    try {
        const result: unknown = await window.webContents.executeJavaScript(probe, true);
        console.log(`[shell] isolation-probe ${String(result)}`);
    } catch (error) {
        console.error(`[shell] isolation-probe failed: ${String(error)}`);
    }

    if (Number.isFinite(probeExitMs) && probeExitMs > 0) {
        setTimeout(() => {
            console.log('[shell] probe-exit reached, quitting');
            app.quit();
        }, probeExitMs);
    }
};
