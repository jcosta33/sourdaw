import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { LEVAIN_SOURCE } from '../levainSource.ts';

const directories: string[] = [];
const scripts = ['download-levain-samples.ts', 'download-levain-samples-direct.ts'];
const names = ['Test_C4_v1_rr1.wav', 'Test_C4_v1_rr2.wav', 'Test_Eb4_v2_rr1.wav'];

function fixture() {
    const cwd = mkdtempSync(join(tmpdir(), 'levain-tooling-'));
    directories.push(cwd);
    const preload = join(cwd, 'preload.mjs');
    writeFileSync(
        preload,
        `
import { appendFileSync } from 'node:fs';
const revision = ${JSON.stringify(LEVAIN_SOURCE.revision)};
const names = ${JSON.stringify(names)};
const api = 'https://api.github.com/repos/sgossner/VSCO-2-CE/contents/';
const tree = 'https://github.com/sgossner/VSCO-2-CE/tree/' + revision + '/';
globalThis.setTimeout = (callback) => { callback(); return 0; };
globalThis.fetch = async (url) => {
    appendFileSync('fetch.log', url + '\\n');
    if (url.startsWith(api) && url.endsWith('?ref=' + revision)) {
        const selected = url.includes('Strings/Solo%20Violin/Arco%20Vib');
        return new Response(JSON.stringify(selected ? names.map(name => ({ name })) : []));
    }
    if (url.startsWith(tree)) {
        const selected = url.includes('Strings/Solo%20Violin/spic');
        const html = selected ? names.map(name => '/sgossner/VSCO-2-CE/blob/' + revision + '/Strings/Solo%20Violin/spic/' + name).join('"') : '';
        return new Response(html);
    }
    throw new Error('Unexpected fetch: ' + url);
};
`
    );
    return { cwd, preload };
}

function run(script: string, cwd: string, preload: string, optIn: string | undefined, args: string[] = []) {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: `--import=${preload}` };
    delete env.SOURDAW_ALLOW_PUBLIC_SAMPLE_DOWNLOAD;
    if (optIn !== undefined) {
        env.SOURDAW_ALLOW_PUBLIC_SAMPLE_DOWNLOAD = optIn;
    }
    return spawnSync(process.execPath, [resolve('scripts', script), ...args], { cwd, env, encoding: 'utf8' });
}

afterEach(() => {
    for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

describe.each(scripts)('%s', (script) => {
    it.each([undefined, '0'])('refuses without opt-in %s and gives policy priority', (optIn) => {
        const { cwd, preload } = fixture();
        const refused = run(script, cwd, preload, optIn);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain('Refusing to write public/samples/levain');
        expect(refused.stdout).toBe('');
        expect(readdirSync(cwd)).toEqual(['preload.mjs']);

        const policy = run(script, cwd, preload, '1', ['--print-asset-policy']);
        expect(policy.status).toBe(0);
        expect(policy.stdout).toContain('Sourdaw public sample asset policy:');
        expect(policy.stderr).toBe('');
        expect(readdirSync(cwd)).toEqual(['preload.mjs']);
    });

    it('uses pinned listings and cached files to generate zones offline', () => {
        const { cwd, preload } = fixture();
        const output = join(cwd, 'public/samples/levain/violin-1');
        mkdirSync(output, { recursive: true });
        for (const name of names) {
            writeFileSync(join(output, name), 'inert');
        }
        if (script.includes('-direct')) {
            writeFileSync(
                join(output, 'manifest.json'),
                JSON.stringify({ articulations: [{ type: 'sustain', extra: 'retained' }, { extra: 'untyped' }] })
            );
        }
        const result = run(script, cwd, preload, '1');
        expect(result.status, result.stderr).toBe(0);
        const manifest = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'));
        expect(manifest).toMatchObject({
            version: 1,
            instrumentId: 'violin-1',
            sampleRate: 44100,
            micPositions: ['close'],
        });
        expect(manifest.articulations[0]).toMatchObject(
            script.includes('-direct') ? { type: 'sustain', extra: 'retained' } : { type: 'sustain' }
        );
        const requests = readFileSync(join(cwd, 'fetch.log'), 'utf8').trim().split('\n');
        const prefix = script.includes('-direct')
            ? `https://github.com/sgossner/VSCO-2-CE/tree/${LEVAIN_SOURCE.revision}/`
            : 'https://api.github.com/repos/sgossner/VSCO-2-CE/contents/';
        expect(requests.every((request) => request.startsWith(prefix))).toBe(true);
        const directTree = `https://github.com/sgossner/VSCO-2-CE/tree/${LEVAIN_SOURCE.revision}/`;
        expect(requests).not.toContain(`${directTree}Strings/Solo%20Violin/Arco%20Vib`);
        expect(requests.includes(`${directTree}Strings/Solo%20Violin/spic`)).toBe(script.includes('-direct'));
        expect(manifest.articulations.some((entry: { extra?: string }) => entry.extra === 'untyped')).toBe(
            script.includes('-direct')
        );
        const zones = manifest.articulations.at(-1).zones;
        expect(zones).toHaveLength(3);
        expect(
            zones.map(
                (zone: {
                    rootNote: number;
                    loKey: number;
                    hiKey: number;
                    loVel: number;
                    hiVel: number;
                    rrPos: number;
                    rrLen: number;
                }) => [zone.rootNote, zone.loKey, zone.hiKey, zone.loVel, zone.hiVel, zone.rrPos, zone.rrLen]
            )
        ).toEqual([
            [60, 55, 62, 0, 63, 0, 2],
            [60, 55, 62, 0, 63, 1, 2],
            [63, 63, 103, 64, 127, 0, 1],
        ]);
    });
});
