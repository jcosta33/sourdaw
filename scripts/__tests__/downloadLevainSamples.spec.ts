import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { gitObjectSha } from '../checkLevainUpstreamProof.ts';
import { processArt } from '../download-levain-samples-direct.ts';
import { downloadSample, hasCompleteSample, pinnedDirectFiles, publishDownload } from '../levainDownloadFiles.ts';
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
const recoveryFiles = readdirSync(resolve('public/samples/levain/violin-1'))
    .filter((name) => name.startsWith('LLVln_spic_') && name.endsWith('.wav'))
    .filter((name) => name !== pinnedFile)
    .concat(pinnedFile);

function pinnedSample(name: string) {
    return readFileSync(resolve('public/samples/levain/violin-1', name));
}

function git(cwd: string, args: string[]) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(result.stderr);
    }
    return result.stdout.trim();
}

function makeAvailable(cwd: string) {
    git(cwd, ['--git-dir', join(cwd, 'upstream.git'), 'hash-object', '-w', pinnedPath]);
}

function fixture(listing = names, articulation = 'spic') {
    const cwd = mkdtempSync(join(tmpdir(), 'levain-tooling-'));
    directories.push(cwd);
    const preload = join(cwd, 'preload.mjs');
    writeFileSync(
        preload,
        `
import { appendFileSync } from 'node:fs';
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
    throw new Error('Unexpected fetch: ' + url);
};
`
    );
    const repo = join(cwd, 'upstream.git');
    git(cwd, ['init', '--bare', '--template=', '--object-format=sha1', repo]);
    git(cwd, ['--git-dir', repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
    return { cwd, preload };
}

function run(script: string, cwd: string, preload: string, optIn: string | undefined, args: string[] = []) {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: `--import=${preload}`,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${pathToFileURL(join(cwd, 'upstream.git')).href}.insteadOf`,
        GIT_CONFIG_VALUE_0: LEVAIN_SOURCE.repository,
        GIT_ALLOW_PROTOCOL: 'file',
        GIT_TRACE: join(cwd, 'git.log'),
    };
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
    expect(readdirSync(cwd)).toEqual(['preload.mjs', 'upstream.git']);
});

it('rejects pizzicato samples in the spiccato listing before publishing any files', () => {
    const { cwd, preload } = fixture(names, 'Pizz');
    const result = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unexpected sample path in pinned directory listing');
    const output = join(cwd, 'public/samples/levain/violin-1');
    expect(existsSync(output) ? readdirSync(output) : []).toEqual([]);
    expect(readFileSync(join(cwd, 'fetch.log'), 'utf8')).not.toContain('raw.githubusercontent.com');
    expect(existsSync(join(cwd, 'git.log'))).toBe(false);
});

describe.each(scripts)('%s', (script) => {
    it.each([undefined, '0'])('refuses without opt-in %s and gives policy priority', (optIn) => {
        const { cwd, preload } = fixture();
        const refused = run(script, cwd, preload, optIn);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain('Refusing to write public/samples/levain');
        expect(refused.stdout).toBe('');
        expect(readdirSync(cwd)).toEqual(['preload.mjs', 'upstream.git']);

        const policy = run(script, cwd, preload, '1', ['--print-asset-policy']);
        expect(policy.status).toBe(0);
        expect(policy.stdout).toContain('Sourdaw public sample asset policy:');
        expect(policy.stderr).toBe('');
        expect(readdirSync(cwd)).toEqual(['preload.mjs', 'upstream.git']);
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
        expect(zones).toHaveLength(direct ? 60 : 3);
        const directExpected = [
            [43, 43, 44, 0, 63, 0, 2],
            [43, 43, 44, 0, 63, 1, 2],
            [43, 43, 44, 64, 127, 0, 2],
            [43, 43, 44, 64, 127, 1, 2],
        ];
        const legacyExpected = [
            [60, 55, 62, 0, 63, 0, 2],
            [60, 55, 62, 0, 63, 1, 2],
            [63, 63, 103, 64, 127, 0, 1],
        ];
        const expected = direct ? directExpected : legacyExpected;
        expect(
            zones
                .slice(0, expected.length)
                .map(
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
        ).toEqual(expected);
    });
});

it('selects only direct WAV leaves from the pinned tree', () => {
    const blobs = new Map([
        ['dir/Test_C4.wav', 'a'],
        ['dir/Test_C4.txt', 'b'],
        ['dir/nested/Test_C4.wav', 'c'],
    ]);
    expect(pinnedDirectFiles(blobs, 'dir', () => true)).toEqual(new Set(['Test_C4.wav']));
});

it('rejects sparse listings before fetching or publishing', () => {
    const { cwd, preload } = fixture(recoveryFiles.slice(0, 2));
    const output = join(cwd, 'public/samples/levain/violin-1');
    const result = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(result.stderr).toContain('Incomplete listing');
    expect(existsSync(join(output, 'manifest.json'))).toBe(false);
    expect(existsSync(join(cwd, 'git.log'))).toBe(false);
    expect(recoveryFiles).toHaveLength(60);
    for (const name of recoveryFiles) {
        writeFileSync(join(output, name), pinnedSample(name));
    }
    const preloadText = readFileSync(preload, 'utf8');
    writeFileSync(
        preload,
        preloadText.replace(JSON.stringify(recoveryFiles.slice(0, 2)), JSON.stringify(recoveryFiles))
    );
    const recovered = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8')).articulations[0].zones).toHaveLength(60);
});

it('rebuilds duplicate recorded zones from the complete listing', () => {
    const { cwd, preload } = fixture(recoveryFiles);
    const output = join(cwd, 'public/samples/levain/violin-1');
    mkdirSync(output, { recursive: true });
    for (const name of recoveryFiles) {
        writeFileSync(join(output, name), pinnedSample(name));
    }
    const zones = recoveryFiles.concat(pinnedFile).map((file) => ({ file }));
    writeFileSync(join(output, 'manifest.json'), JSON.stringify({ articulations: [{ type: 'spiccato', zones }] }));
    const result = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(result.status, result.stderr).toBe(0);
    const rebuilt = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8')).articulations[0].zones;
    expect(rebuilt).toHaveLength(60);
    expect(new Set(rebuilt.map((zone: { file: string }) => zone.file)).size).toBe(60);
});

it('repairs a sample without changing the shipped complete manifest', () => {
    const { cwd, preload } = fixture(recoveryFiles);
    const output = join(cwd, 'public/samples/levain/violin-1');
    mkdirSync(output, { recursive: true });
    for (const name of recoveryFiles.slice(0, -1)) {
        writeFileSync(join(output, name), pinnedSample(name));
    }
    const manifestPath = join(output, 'manifest.json');
    const prior = readFileSync(resolve('public/samples/levain/violin-1/manifest.json'));
    writeFileSync(manifestPath, prior);
    makeAvailable(cwd);
    const result = run('download-levain-samples-direct.ts', cwd, preload, '1');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(manifestPath)).toEqual(prior);
    expect(readFileSync(join(output, pinnedFile))).toEqual(pinnedSample(pinnedFile));
});

it.each([
    ['substituted', wav, 'Sample content differs from pinned upstream blob'],
    ['truncated', Buffer.from('RIFF'), 'Incomplete or invalid WAV response'],
])('rejects %s blob bytes before publication', async (_name, bytes, message) => {
    const { cwd } = fixture();
    const path = `source/${pinnedFile}`;
    const blobs = new Map([[path, gitObjectSha('blob', pinnedSample(pinnedFile))]]);
    await expect(downloadSample('source', cwd, pinnedFile, blobs, async () => bytes)).rejects.toThrow(message);
    expect(existsSync(join(cwd, pinnedFile))).toBe(false);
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
    for (const name of recoveryFiles.slice(0, -1)) {
        writeFileSync(join(output, name), pinnedSample(name));
    }
    const damaged = join(output, pinnedFile);
    const damagedBytes = damage === 'truncated' ? wav.subarray(0, 44) : wav;
    writeFileSync(damaged, damagedBytes);
    const path = join(output, 'manifest.json');
    let prior: string;
    if (complete) {
        prior = readFileSync(resolve('public/samples/levain/violin-1/manifest.json'), 'utf8');
    } else {
        prior = JSON.stringify({
            articulations: [{ type: 'spiccato', id: 7, zones: recoveryFiles.slice(0, -1).map((file) => ({ file })) }],
        });
    }
    writeFileSync(path, prior);
    const script = 'download-levain-samples-direct.ts';
    expect(run(script, cwd, preload, '1').stderr).toContain(pinnedFile);
    expect(readFileSync(path, 'utf8')).toBe(prior);
    expect(readFileSync(damaged)).toEqual(damagedBytes);
    makeAvailable(cwd);
    const result = run(script, cwd, preload, '1');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(damaged).equals(readFileSync(pinnedPath))).toBe(true);
    expect(
        JSON.parse(readFileSync(path, 'utf8')).articulations.find(
            (entry: { type: string }) => entry.type === 'spiccato'
        ).zones
    ).toHaveLength(60);
    expect(readFileSync(path, 'utf8') === prior).toBe(complete);
});

it.each(['fresh', 'legacy', 'interrupted'])(
    'recovers %s partial direct downloads without duplicating zones',
    (scenario) => {
        const { cwd, preload } = fixture(recoveryFiles);
        const script = 'download-levain-samples-direct.ts';
        const output = join(cwd, 'public/samples/levain/violin-1');
        mkdirSync(output, { recursive: true });
        const path = join(output, 'manifest.json');
        const cached = recoveryFiles.slice(0, -1);
        for (const name of cached) {
            writeFileSync(join(output, name), pinnedSample(name));
        }
        if (scenario === 'legacy') {
            writeFileSync(
                path,
                JSON.stringify({
                    micPositions: ['close', 'room'],
                    legatoTransitions: [
                        { file: pinnedFile, interval: 2, transitionType: 'slurred', dynamic: 'mf', crossfadeOutMs: 15 },
                    ],
                    articulations: [
                        {
                            type: 'spiccato',
                            id: 7,
                            zones: cached.map((file) => {
                                if (file === 'LLVln_spic_C4_v1_rr1.wav') {
                                    return {
                                        file,
                                        rootNote: 61,
                                        gainDb: 3.5,
                                        micId: 1,
                                        loopMode: 'forward',
                                        loKey: 1,
                                        hiKey: 2,
                                        loVel: 4,
                                        hiVel: 4,
                                        rrPos: 9,
                                        rrLen: 9,
                                    };
                                }
                                return { file };
                            }),
                        },
                    ],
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
        makeAvailable(cwd);
        const recovered = run(script, cwd, preload, '1');
        expect(recovered.status, recovered.stderr).toBe(0);
        const complete = readFileSync(path, 'utf8');
        const manifest = JSON.parse(complete);
        expect(manifest.articulations).toHaveLength(1);
        expect(manifest.micPositions).toEqual(scenario === 'legacy' ? ['close', 'room'] : ['close']);
        const transitions = [
            { file: pinnedFile, interval: 2, transitionType: 'slurred', dynamic: 'mf', crossfadeOutMs: 15 },
        ];
        const expectedTransitions = scenario === 'legacy' ? transitions : undefined;
        expect(manifest.legatoTransitions).toEqual(expectedTransitions);
        expect(new Set(manifest.articulations[0].zones.map((zone: { file: string }) => zone.file))).toEqual(
            new Set(recoveryFiles)
        );
        expect(manifest.articulations[0].zones).toHaveLength(60);
        const authored = manifest.articulations[0].zones.find(
            (zone: { file: string }) => zone.file === 'LLVln_spic_C4_v1_rr1.wav'
        );
        const legacyZone = { rootNote: 61, gainDb: 3.5, micId: 1, loopMode: 'forward', rrPos: 0, rrLen: 2 };
        const defaultZone = { rootNote: 60, gainDb: 0, micId: 0, loopMode: 'none', rrPos: 0, rrLen: 2 };
        const expectedZone = scenario === 'legacy' ? legacyZone : defaultZone;
        expect(authored).toMatchObject(expectedZone);

        for (const zone of manifest.articulations[0].zones) {
            expect(zone.loKey).toBeLessThanOrEqual(zone.rootNote);
            expect(zone.hiKey).toBeGreaterThanOrEqual(zone.rootNote);
        }
        expect(readFileSync(join(output, pinnedFile)).equals(readFileSync(pinnedPath))).toBe(true);
        expect(run(script, cwd, preload, '1').status).toBe(0);
        expect(readFileSync(path, 'utf8')).toEqual(complete);
        const trace = readFileSync(join(cwd, 'git.log'), 'utf8');
        const id = gitObjectSha('blob', pinnedSample(pinnedFile));
        const fetches = trace.split('\n').filter((line) => line.includes('built-in: git') && line.includes(' fetch '));
        expect(fetches).toHaveLength(2);
        expect(fetches.every((line) => line.includes(id))).toBe(true);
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
            readBlob: async () => {
                throw new Error('Unexpected download');
            },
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

it('assigns 128 velocity layers once and rejects 129 before sample reads', async () => {
    const { cwd } = fixture();
    const blobs = new Map<string, string>();
    const files = Array.from({ length: 129 }, (_, index) => `Test_C4_v${index + 1}.wav`);
    for (const name of files) {
        writeFileSync(join(cwd, name), wav);
        blobs.set(`Synthetic/${name}`, gitObjectSha('blob', wav));
    }
    const readBlob = vi.fn().mockRejectedValue(new Error('Unexpected download'));
    const keyRange: [number, number] = [55, 103];
    const args = {
        blobs,
        readBlob,
        vscoPath: 'Synthetic',
        artType: 'spiccato',
        artId: 7,
        loopMode: 'none',
        keyRange,
        outDir: cwd,
    };
    const result = await processArt({ ...args, files: files.slice(0, 128) });
    expect(result?.zones.map((zone) => [zone.loVel, zone.hiVel])).toEqual(
        Array.from({ length: 128 }, (_, index) => [index, index])
    );
    await expect(processArt({ ...args, files })).rejects.toThrow('More velocity layers');
    expect(readBlob).not.toHaveBeenCalled();
});

it('assigns adjacent sample roots to non-overlapping key ranges', async () => {
    const { cwd } = fixture();
    const files = ['Test_C4_v1.wav', 'Test_C#4_v1.wav'];
    const blobs = new Map<string, string>();
    for (const name of files) {
        writeFileSync(join(cwd, name), wav);
        blobs.set(`Synthetic/${name}`, gitObjectSha('blob', wav));
    }
    const result = await processArt({
        blobs,
        files,
        vscoPath: 'Synthetic',
        artType: 'spiccato',
        artId: 7,
        loopMode: 'none',
        keyRange: [55, 103],
        outDir: cwd,
        readBlob: async () => {
            throw new Error('Unexpected download');
        },
    });
    expect(result?.zones.map((zone) => [zone.rootNote, zone.loKey, zone.hiKey])).toEqual([
        [60, 55, 60],
        [61, 61, 103],
    ]);
});

it('orders pinned trombone take spellings consistently regardless of listing order', async () => {
    const { cwd } = fixture();
    const files = ['tenortbn_stac_A#2_v4_r2.wav', 'tenortbn_stac_A#2_v4_rr1.wav'];
    const blobs = new Map<string, string>();
    for (const file of files) {
        writeFileSync(join(cwd, file), wav);
        blobs.set(`Synthetic/${file}`, gitObjectSha('blob', wav));
    }
    for (const listing of [files, [...files].reverse()]) {
        const result = await processArt({
            blobs,
            files: listing,
            vscoPath: 'Synthetic',
            artType: 'staccato',
            artId: 8,
            loopMode: 'none',
            keyRange: [34, 75],
            outDir: cwd,
            readBlob: async () => {
                throw new Error('Unexpected download');
            },
        });
        expect(result?.zones.map((zone) => [zone.file, zone.rrPos, zone.rrLen])).toEqual([
            [files[1], 0, 2],
            [files[0], 1, 2],
        ]);
    }
});
