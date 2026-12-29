// @vitest-environment node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { sourdawImmutableHmrClientPlugin } from '../sourdawImmutableHmrClientPlugin.ts';

import type { ResolvedConfig, ServerOptions } from 'vite';

const vitePkgDir = dirname(fileURLToPath(import.meta.resolve('vite/package.json')));
const CLIENT_ENTRY = resolve(vitePkgDir, 'dist/client/client.mjs').replaceAll('\\', '/');

function runConfigResolved(
    hmr: ServerOptions['hmr'],
    overrides?: { bundledDev?: boolean; command?: 'serve' | 'build' }
) {
    const plugin = sourdawImmutableHmrClientPlugin();
    const configResolved = plugin.configResolved;
    if (typeof configResolved !== 'function') {
        throw new TypeError('Expected a function configResolved hook');
    }
    const config = {
        command: overrides?.command ?? 'serve',
        base: '/',
        server: { hmr },
        experimental: { bundledDev: overrides?.bundledDev ?? false },
        html: {},
        webSocketToken: 'token',
    } as unknown as ResolvedConfig;
    const context = {} as unknown as ThisParameterType<typeof configResolved>;
    void configResolved.call(context, config);
    return plugin;
}

function runLoad(plugin: ReturnType<typeof sourdawImmutableHmrClientPlugin>, id: string): string | null {
    const load = plugin.load;
    if (typeof load !== 'function') {
        throw new TypeError('Expected a function load hook');
    }
    const context = {} as unknown as ThisParameterType<typeof load>;
    const options = { ssr: false } as unknown as Parameters<typeof load>[1];
    const result = load.call(context, id, options);
    if (result === null || typeof result === 'string') {
        return result;
    }
    throw new Error('Expected null or string load result');
}

describe('sourdawImmutableHmrClientPlugin', () => {
    it('returns null when HMR is enabled or configured as an object', () => {
        for (const hmr of [true, { overlay: false }]) {
            const plugin = runConfigResolved(hmr);
            expect(runLoad(plugin, CLIENT_ENTRY)).toBeNull();
        }
    });

    it('returns null for build command and bundledDev', () => {
        expect(runLoad(runConfigResolved(false, { command: 'build' }), CLIENT_ENTRY)).toBeNull();
        expect(runLoad(runConfigResolved(false, { bundledDev: true }), CLIENT_ENTRY)).toBeNull();
    });

    it('replaces only the exact Vite client.mjs id when hmr is false', () => {
        const plugin = runConfigResolved(false);
        expect(runLoad(plugin, `${CLIENT_ENTRY}?v=1`)).toEqual(expect.any(String));
        expect(runLoad(plugin, '/other/client.mjs')).toBeNull();
        expect(runLoad(plugin, `${CLIENT_ENTRY.replace('client.mjs', 'other.mjs')}?x=1`)).toBeNull();
        const fakeOtherDir = resolve(dirname(CLIENT_ENTRY), '..', 'client.mjs');
        expect(fakeOtherDir).not.toBe(CLIENT_ENTRY);
        expect(runLoad(plugin, fakeOtherDir)).toBeNull();
    });

    it('emits a client module with the expected exports and no reload or polling path', () => {
        const source = runLoad(runConfigResolved(false), CLIENT_ENTRY);
        expect(source).toBeTypeOf('string');
        if (typeof source !== 'string') {
            throw new TypeError('Expected client source');
        }
        expect(source).not.toContain('location.reload');
        expect(source).not.toContain('waitForSuccessfulPing');
        expect(source).not.toContain('Polling for restart');
        expect(source).not.toContain('__HMR_ENABLED__');
        for (const name of ['ErrorOverlay', 'createHotContext', 'injectQuery', 'removeStyle', 'updateStyle']) {
            expect(source).toMatch(new RegExp(`export \\{[^}]*\\b${name}\\b[^}]*\\}`, 'u'));
        }
        expect(source).toContain('class ErrorOverlay');
        expect(source).toContain('function createHotContext');
        expect(source).toContain('function injectQuery');
        expect(source).toContain('function updateStyle');
        expect(source).toContain('function removeStyle');
    });
});
