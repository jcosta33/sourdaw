import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Connect, PreviewServer, ResolvedConfig, ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodedSamplePaths } from '../encodedSamplePaths.ts';

type RecordedResponse = {
    statusCode: number;
    headers: Map<string, string | number>;
    body: Buffer;
    ended: boolean;
    setHeader: (name: string, value: string | number) => void;
    end: (chunk?: string | Buffer) => void;
};

function createResponse(): RecordedResponse {
    const response: RecordedResponse = {
        statusCode: 200,
        headers: new Map(),
        body: Buffer.alloc(0),
        ended: false,
        setHeader(name, value) {
            response.headers.set(name.toLowerCase(), value);
        },
        end(chunk) {
            if (typeof chunk === 'string') {
                response.body = Buffer.from(chunk);
            } else if (chunk) {
                response.body = Buffer.from(chunk);
            }
            response.ended = true;
        },
    };
    return response;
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

    if (typeof plugin.configResolved === 'function') {
        plugin.configResolved.call({} as never, config);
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
        plugin.configureServer.call({} as never, fakeServer as unknown as ViteDevServer);
    }
    if (mode === 'preview' && typeof plugin.configurePreviewServer === 'function') {
        plugin.configurePreviewServer.call({} as never, fakeServer as unknown as PreviewServer);
    }

    if (!captured) {
        throw new Error(`Expected middleware to be registered for ${mode}`);
    }
    return captured;
}

function invoke(
    middleware: Connect.NextHandleFunction,
    url: string,
    method = 'GET'
): { response: RecordedResponse; nextCalled: boolean } {
    const response = createResponse();
    let nextCalled = false;
    middleware(
        { url, method } as unknown as Connect.IncomingMessage,
        response as unknown as Parameters<Connect.NextHandleFunction>[1],
        () => {
            nextCalled = true;
        }
    );
    return { response, nextCalled };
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
            it('serves %23 filenames with audio/wav, exact bytes, and configured COOP/COEP headers', () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(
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

            it('handles HEAD requests with Content-Length and empty body', () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(
                    middleware,
                    '/samples/levain/double-bass/BKCtbss_SusVib_F%230_v1_rr1.wav',
                    'HEAD'
                );

                expect(nextCalled).toBe(false);
                expect(response.ended).toBe(true);
                expect(response.statusCode).toBe(200);
                expect(response.headers.get('content-length')).toBe(sharpBytes.byteLength);
                expect(response.body.byteLength).toBe(0);
            });

            it('strips query strings before resolving encoded paths', () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(
                    middleware,
                    '/samples/levain/double-bass/BKCtbss_SusVib_F%230_v1_rr1.wav?v=2'
                );

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(200);
                expect(response.body.equals(sharpBytes)).toBe(true);
            });

            it('returns 404 without calling next() for missing sample files', () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(middleware, '/samples/levain/double-bass/DOES_NOT_EXIST.wav');

                expect(nextCalled).toBe(false);
                expect(response.ended).toBe(true);
                expect(response.statusCode).toBe(404);
                expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
                expect(response.body.toString('utf8')).toBe('Not found');
            });

            it('returns 404 without calling next() for directory paths under /samples/', () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(middleware, '/samples/levain/');

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(404);
            });

            it.each([
                '/samples/../package.json',
                '/samples/%2e%2e/package.json',
                '/samples/..%2fpackage.json',
                '/samples/a%00b.wav',
            ])('returns 403 without calling next() for unsafe path %s', (url) => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(middleware, url);

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(403);
            });

            it('returns 400 without calling next() for malformed percent-encoding', () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(middleware, '/samples/bad%E0%A4%A.wav');

                expect(nextCalled).toBe(false);
                expect(response.statusCode).toBe(400);
            });

            it.each(['/assets/app.js', '/'])('calls next() for non-/samples/ path %s', (url) => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(middleware, url);

                expect(nextCalled).toBe(true);
                expect(response.ended).toBe(false);
                expect(response.headers.size).toBe(0);
            });

            it('calls next() for non-GET/HEAD methods', () => {
                const middleware = createMiddleware(mode, tempRoot);
                const { response, nextCalled } = invoke(middleware, '/samples/foo.wav', 'POST');

                expect(nextCalled).toBe(true);
                expect(response.ended).toBe(false);
            });
        });
    }
});
