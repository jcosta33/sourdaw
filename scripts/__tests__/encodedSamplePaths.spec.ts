import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodedSamplePaths } from '../encodedSamplePaths.ts';

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Connect, PreviewServer, ResolvedConfig, ViteDevServer } from 'vite';

class RecordedResponse extends Writable {
    public statusCode = 200;
    public headersSent = false;
    public readonly headers = new Map<string, string | number>();
    public readonly chunks: Buffer[] = [];
    public ended = false;

    public override _write(
        chunk: string | Buffer,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void
    ): void {
        this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        callback();
    }

    public setHeader(name: string, value: string | number): void {
        this.headers.set(name.toLowerCase(), value);
    }

    public removeHeader(name: string): void {
        this.headers.delete(name.toLowerCase());
    }

    public override end(
        chunk?: string | Buffer | (() => void),
        encoding?: BufferEncoding | (() => void),
        cb?: () => void
    ): this {
        this.ended = true;
        this.headersSent = true;
        if (typeof chunk === 'function') {
            return super.end(chunk);
        }
        if (typeof encoding === 'function') {
            return super.end(chunk, encoding);
        }
        if (encoding === undefined) {
            return super.end(chunk, cb);
        }
        return super.end(chunk, encoding, cb);
    }

    public get body(): Buffer {
        return Buffer.concat(this.chunks);
    }
}

function createMiddleware(mode: 'server' | 'preview', root: string): Connect.NextHandleFunction {
    const plugin = encodedSamplePaths();
    let captured: Connect.NextHandleFunction | undefined;
    const config = {
        root,
        publicDir: join(root, 'public'),
        build: { outDir: 'dist' },
        server: {
            headers: {
                'Cross-Origin-Opener-Policy': 'same-origin',
                'Cross-Origin-Embedder-Policy': 'require-corp',
            },
        },
        preview: {
            headers: {
                'Cross-Origin-Opener-Policy': 'same-origin',
                'Cross-Origin-Embedder-Policy': 'require-corp',
            },
        },
    } as unknown as ResolvedConfig;

    const configResolved = plugin.configResolved;
    if (typeof configResolved === 'function') {
        const configContext = {} as unknown as ThisParameterType<typeof configResolved>;
        void configResolved.call(configContext, config);
    }

    const fakeServer = {
        config,
        middlewares: {
            use(handler: Connect.NextHandleFunction) {
                captured = handler;
            },
        },
    };

    if (mode === 'server' && typeof plugin.configureServer === 'function') {
        const serverContext = {} as unknown as ThisParameterType<typeof plugin.configureServer>;
        void plugin.configureServer.call(serverContext, fakeServer as unknown as ViteDevServer);
    }
    if (mode === 'preview' && typeof plugin.configurePreviewServer === 'function') {
        const previewContext = {} as unknown as ThisParameterType<typeof plugin.configurePreviewServer>;
        void plugin.configurePreviewServer.call(previewContext, fakeServer as unknown as PreviewServer);
    }

    if (!captured) {
        throw new Error(`Expected middleware to be registered for ${mode}`);
    }
    return captured;
}

async function invoke(
    middleware: Connect.NextHandleFunction,
    url: string,
    method = 'GET'
): Promise<{ response: RecordedResponse; nextCalled: boolean }> {
    const response = new RecordedResponse();
    const state = { nextCalled: false };

    const finished = new Promise<void>((resolve) => {
        response.once('finish', () => resolve());
        response.once('close', () => resolve());
    });

    middleware({ url, method } as unknown as IncomingMessage, response as unknown as ServerResponse, () => {
        state.nextCalled = true;
    });

    if (!state.nextCalled) {
        await finished;
    }
    return { response, nextCalled: state.nextCalled };
}

describe('encodedSamplePaths', () => {
    let tempRoot = '';
    const sharpBytes = Buffer.from('RIFF-SHARP-SAMPLE-BYTES');

    beforeEach(() => {
        tempRoot = mkdtempSync(join(tmpdir(), 'sourdaw-encoded-samples-'));
        const publicDir = join(tempRoot, 'public', 'samples', 'levain', 'double-bass');
        const distDir = join(tempRoot, 'dist', 'samples', 'levain', 'double-bass');
        mkdirSync(publicDir, { recursive: true });
        mkdirSync(distDir, { recursive: true });
        writeFileSync(join(publicDir, 'BKCtbss_SusVib_F#0_v1_rr1.wav'), sharpBytes);
        writeFileSync(join(distDir, 'BKCtbss_SusVib_F#0_v1_rr1.wav'), sharpBytes);
        writeFileSync(join(tempRoot, 'public', 'package.json'), '{"secret":true}');
        writeFileSync(join(tempRoot, 'dist', 'package.json'), '{"secret":true}');
    });

    afterEach(() => {
        rmSync(tempRoot, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    for (const mode of ['server', 'preview'] as const) {
        describe(`${mode} mode`, () => {
            it('serves %23 filenames with audio/wav, exact bytes, and configured COOP/COEP headers', async () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(
                    middleware,
                    '/samples/levain/double-bass/BKCtbss_SusVib_F%230_v1_rr1.wav'
                );

                expect(nextCalled).toBe(false);
                expect(response.ended).toBe(true);
                expect(response.statusCode).toBe(200);
                expect(response.headers.get('content-type')).toBe('audio/wav');
                expect(response.headers.get('content-length')).toBe(sharpBytes.byteLength);
                expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
                expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
                expect(response.body.equals(sharpBytes)).toBe(true);
            });

            it('handles HEAD requests with Content-Length and empty body', async () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(
                    middleware,
                    '/samples/levain/double-bass/BKCtbss_SusVib_F%230_v1_rr1.wav',
                    'HEAD'
                );

                expect(nextCalled).toBe(false);
                expect(response.ended).toBe(true);
                expect(response.statusCode).toBe(200);
                expect(response.headers.get('content-length')).toBe(sharpBytes.byteLength);
                expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
                expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
                expect(response.body.byteLength).toBe(0);
            });

            it('strips query strings before resolving encoded paths', async () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(
                    middleware,
                    '/samples/levain/double-bass/BKCtbss_SusVib_F%230_v1_rr1.wav?v=2'
                );

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(200);
                expect(response.body.equals(sharpBytes)).toBe(true);
            });

            it('returns 404 without calling next() for missing sample files', async () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(
                    middleware,
                    '/samples/levain/double-bass/DOES_NOT_EXIST.wav'
                );

                expect(nextCalled).toBe(false);
                expect(response.ended).toBe(true);
                expect(response.statusCode).toBe(404);
                expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
                expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
                expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
                expect(response.body.toString('utf8')).toBe('Not found');
            });

            it('returns 404 without calling next() for directory paths under /samples/', async () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(middleware, '/samples/levain/');

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(404);
            });

            it.each([
                '/samples/../package.json',
                '/samples/%2e%2e/package.json',
                '/samples/..%2fpackage.json',
                '/samples/a%00b.wav',
            ])('returns 403 without calling next() for unsafe path %s', async (url) => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(middleware, url);

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(403);
                expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
                expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
            });

            it('returns 400 without calling next() for malformed percent-encoding', async () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(middleware, '/samples/bad%E0%A4%A.wav');

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(400);
                expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
                expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
            });

            it.each(['/assets/app.js', '/'])('calls next() for non-/samples/ path %s', async (url) => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(middleware, url);

                expect(nextCalled).toBe(true);
                expect(response.ended).toBe(false);
                expect(response.headers.size).toBe(0);
            });

            it('calls next() for non-GET/HEAD methods', async () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = await invoke(middleware, '/samples/foo.wav', 'POST');

                expect(nextCalled).toBe(true);
                expect(response.ended).toBe(false);
            });
        });
    }
});
