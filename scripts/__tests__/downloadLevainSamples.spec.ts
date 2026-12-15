import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { gitObjectSha } from '../checkLevainUpstreamProof.ts';
import { processArt } from '../download-levain-samples-direct.ts';
import { hasCompleteSample, publishDownload } from '../levainDownloadFiles.ts';
import { LEVAIN_SOURCE } from '../levainSource.ts';

const wav = Buffer.from(
    '524946462600000057415645666d7420100000000100010080bb0000007701000200100064617461020000000100',
    'hex'
);
const directories: string[] = [];
const scripts = ['download-levain-samples.ts', 'download-levain-samples-direct.ts'];
const names = ['Test_C4_v1_rr1.wav', 'Test_C4_v1_rr2.wav', 'Test_Eb4_v2_rr1.wav'];

const pinnedFile = 'LLVln_spic_E4_v2_rr1.wav';
const pinnedPath = resolve('public/samples/levain/violin-1', pinnedFile);
const recoveryFiles = ['LLVln_spic_C4_v1_rr1.wav', 'LLVln_spic_C4_v1_rr2.wav', pinnedFile];

function pinnedSample(name: string) {
    return readFileSync(resolve('public/samples/levain/violin-1', name));
}

function fixture(listing = names, articulation = 'spic') {
    const cwd = mkdtempSync(join(tmpdir(), 'levain-tooling-'));
    directories.push(cwd);
    const preload = join(cwd, 'preload.mjs');
    writeFileSync(
        preload,
        `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const wav = ${JSON.stringify([...wav])};
const revision = ${JSON.stringify(LEVAIN_SOURCE.revision)};
const names = ${JSON.stringify(listing)};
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
        const html = selected ? names.map(name => '/sgossner/VSCO-2-CE/blob/' + revision + '/Strings/Solo%20Violin/' + ${JSON.stringify(articulation)} + '/' + name).join('"') : '';
        return new Response(html);
    }
    if (url === 'https://raw.githubusercontent.com/sgossner/VSCO-2-CE/' + revision + '/Strings/Solo%20Violin/spic/' + names[2]) {
        if (existsSync('truncated')) return new Response('RIFF');
        if (!existsSync('available')) return new Response(null, {status: 503});
        if (existsSync('substituted')) return new Response(Buffer.from(wav));
        return new Response(readFileSync(${JSON.stringify(pinnedPath)}));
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
    vi.unstubAllGlobals();
    for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

it('distinguishes a missing sample from a directory and rejects unrelated output files', async () => {
    const { cwd } = fixture();
    expect(await hasCompleteSample(join(cwd, 'missing.wav'), gitObjectSha('blob', wav))).toBe(false);
    await expect(hasCompleteSample(cwd, gitObjectSha('blob', wav))).rejects.toThrow();
    await expect(publishDownload(cwd, 'notes.txt', wav)).rejects.toThrow('Expected a sample or manifest filename');
    expect(readdirSync(cwd)).toEqual(['preload.mjs']);
});

it('rejects pizzicato samples in the spiccato listing before publishing any files', () => {
    const { cwd, preload } = fixture(names, 'Pizz');
    const result = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unexpected sample path in pinned directory listing');
    const output = join(cwd, 'public/samples/levain/violin-1');
    expect(existsSync(output) ? readdirSync(output) : []).toEqual([]);
    expect(readFileSync(join(cwd, 'fetch.log'), 'utf8')).not.toContain('raw.githubusercontent.com');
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
        const direct = script.includes('-direct');
        const listing = direct ? recoveryFiles : names;
        const { cwd, preload } = fixture(listing);
        const output = join(cwd, 'public/samples/levain/violin-1');
        mkdirSync(output, { recursive: true });
        for (const name of listing) {
            writeFileSync(join(output, name), direct ? pinnedSample(name) : wav);
        }
        if (direct) {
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
            [direct ? 64 : 63, 63, 103, 64, 127, 0, 1],
        ]);
    });
});

it('rejects a complete WAV that does not match the pinned sample', () => {
    const { cwd, preload } = fixture(recoveryFiles);
    writeFileSync(join(cwd, 'available'), 'yes');
    writeFileSync(join(cwd, 'substituted'), 'yes');
    const failed = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(failed.stderr).toContain('Sample content differs from pinned upstream blob');
    expect(existsSync(join(cwd, 'public/samples/levain/violin-1', pinnedFile))).toBe(false);
});

it('keeps an interrupted HTTP success out of the sample cache', () => {
    const { cwd, preload } = fixture(recoveryFiles);
    const output = join(cwd, 'public/samples/levain/violin-1');
    mkdirSync(output, { recursive: true });
    for (const name of recoveryFiles.slice(0, 2)) {
        writeFileSync(join(output, name), pinnedSample(name));
    }
    writeFileSync(join(cwd, 'truncated'), 'yes');
    const failed = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(failed.stderr).toContain(pinnedFile);
    expect(existsSync(join(output, pinnedFile))).toBe(false);
    expect(existsSync(join(output, 'manifest.json'))).toBe(false);
});

it.each([
    { complete: true, damage: 'truncated' },
    { complete: false, damage: 'truncated' },
    { complete: true, damage: 'substituted' },
    { complete: false, damage: 'substituted' },
])('repairs a $damage cache entry with complete manifest $complete', ({ complete, damage }) => {
    const { cwd, preload } = fixture(recoveryFiles);
    const output = join(cwd, 'public/samples/levain/violin-1');
    mkdirSync(output, { recursive: true });
    for (const name of recoveryFiles.slice(0, 2)) {
        writeFileSync(join(output, name), pinnedSample(name));
    }
    const damaged = join(output, pinnedFile);
    const damagedBytes = damage === 'truncated' ? wav.subarray(0, 44) : wav;
    writeFileSync(damaged, damagedBytes);
    const path = join(output, 'manifest.json');
    const recorded = complete ? recoveryFiles : recoveryFiles.slice(0, 2);
    const prior = JSON.stringify({
        articulations: [{ type: 'spiccato', id: 7, zones: recorded.map((file) => ({ file })) }],
    });
    writeFileSync(path, prior);
    const script = 'download-levain-samples-direct.ts';
    expect(run(script, cwd, preload, '1').stderr).toContain(pinnedFile);
    expect(readFileSync(path, 'utf8')).toBe(prior);
    expect(readFileSync(damaged)).toEqual(damagedBytes);
    writeFileSync(join(cwd, 'available'), 'yes');
    const result = run(script, cwd, preload, '1');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(damaged).equals(readFileSync(pinnedPath))).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).articulations[0].zones).toHaveLength(3);
});

it.each(['fresh', 'legacy', 'interrupted'])(
    'recovers %s partial direct downloads without duplicating zones',
    (scenario) => {
        const { cwd, preload } = fixture(recoveryFiles);
        const script = 'download-levain-samples-direct.ts';
        const output = join(cwd, 'public/samples/levain/violin-1');
        mkdirSync(output, { recursive: true });
        const path = join(output, 'manifest.json');
        const cached = recoveryFiles.slice(0, 2);
        for (const name of cached) {
            writeFileSync(join(output, name), pinnedSample(name));
        }
        if (scenario === 'legacy') {
            writeFileSync(
                path,
                JSON.stringify({
                    articulations: [{ type: 'spiccato', id: 7, zones: cached.map((file) => ({ file })) }],
                })
            );
        }
        if (scenario === 'interrupted') {
            writeFileSync(path, '{"articulations":[');
            writeFileSync(join(output, `${pinnedFile}.part`), 'partial');
        }
        const prior = existsSync(path) ? readFileSync(path, 'utf8') : null;
        const failed = run(script, cwd, preload, '1');
        expect(existsSync(path) ? readFileSync(path, 'utf8') : null).toBe(prior);
        expect(failed.stdout).toContain('Some articulations are incomplete');
        expect(failed.stderr).toContain(pinnedFile);
        writeFileSync(join(cwd, 'available'), 'yes');
        const recovered = run(script, cwd, preload, '1');
        expect(recovered.status, recovered.stderr).toBe(0);
        const complete = readFileSync(path, 'utf8');
        const manifest = JSON.parse(complete);
        expect(manifest.articulations).toHaveLength(1);
        expect(manifest.articulations[0].zones.map((zone: { file: string }) => zone.file)).toEqual(recoveryFiles);
        expect(readFileSync(join(output, pinnedFile)).equals(readFileSync(pinnedPath))).toBe(true);
        expect(run(script, cwd, preload, '1').status).toBe(0);
        expect(readFileSync(path, 'utf8')).toEqual(complete);
        const transfers = readFileSync(join(cwd, 'fetch.log'), 'utf8')
            .split('\n')
            .filter((url) => url.length > 0 && new URL(url).origin === 'https://raw.githubusercontent.com');
        expect(transfers.map((url) => url.split('/').at(-1))).toEqual([pinnedFile, pinnedFile]);
    }
);

it.each([
    ['p', 'loud'],
    ['ppp', 'soft', 'p', 'mp', 'medium', 'mf', 'f', 'loud', 'fff', 'v1', 'v2', 'v10'],
])('orders mixed dynamics starting at %s regardless of listing order', async (...dynamics) => {
    const files = dynamics.flatMap((dynamic) => [1, 2].map((rr) => `Test_A3_${dynamic}_rr${rr}.wav`));
    for (const listing of [files, [...files].reverse()]) {
        const { cwd } = fixture(listing);
        const vscoPath = 'Synthetic';
        const blobs = new Map<string, string>();
        for (const name of listing) {
            writeFileSync(join(cwd, name), wav);
            blobs.set(`${vscoPath}/${name}`, gitObjectSha('blob', wav));
        }
        const fetch = vi.fn().mockRejectedValue(new Error('Unexpected download'));
        vi.stubGlobal('fetch', fetch);
        const result = await processArt({
            blobs,
            files: listing,
            vscoPath,
            artType: 'spiccato',
            artId: 7,
            loopMode: 'none',
            keyRange: [55, 103],
            outDir: cwd,
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(result).not.toBeNull();
        const zones = result?.zones ?? [];
        expect(zones.map((zone: { file: string }) => zone.file)).toEqual(files);
        let next = 0;
        for (let i = 0; i < files.length; i += 2) {
            const zone = zones[i];
            if (!zone) {
                throw new Error(`Missing velocity layer at index ${i}`);
            }
            expect(zone).toMatchObject({ loVel: next, rrPos: 0, rrLen: 2 });
            expect(zone.hiVel).toBeGreaterThanOrEqual(next);
            expect(zones[i + 1]).toMatchObject({ loVel: next, hiVel: zone.hiVel, rrPos: 1, rrLen: 2 });
            next = zone.hiVel + 1;
        }
        expect(next).toBe(128);
    }
});
