#!/usr/bin/env node
/**
 * download-levain-samples-direct.mjs
 *
 * Downloads VSCO-2-CE samples directly from raw.githubusercontent.com
 * WITHOUT using the GitHub API (no rate limiting).
 *
 * Source: https://github.com/sgossner/VSCO-2-CE
 * License: CC0 (public domain — no attribution required)
 *
 * Usage:
 *   node scripts/download-levain-samples-direct.ts --print-asset-policy
 *   SOURDAW_ALLOW_PUBLIC_SAMPLE_DOWNLOAD=1 node scripts/download-levain-samples-direct.ts
 */

import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { checkLevainUpstreamProof, gitObjectSha } from './checkLevainUpstreamProof.ts';
import {
    completeWave,
    hasCompleteSample,
    isSampleName,
    publishDownload,
    readExistingArticulations,
    recordedFiles,
} from './levainDownloadFiles.ts';
import { LEVAIN_SOURCE } from './levainSource.ts';

const VSCO_REVISION = LEVAIN_SOURCE.revision;
const RAW_BASE = `https://raw.githubusercontent.com/sgossner/VSCO-2-CE/${VSCO_REVISION}`;
const OUT_DIR = 'public/samples/levain';
const PUBLIC_SAMPLE_DOWNLOAD_OPT_IN_ENV = 'SOURDAW_ALLOW_PUBLIC_SAMPLE_DOWNLOAD';
const PRINT_ASSET_POLICY_FLAG = '--print-asset-policy';
const PUBLIC_SAMPLE_ASSET_POLICY = [
    'Sourdaw public sample asset policy:',
    '- public/samples/levain is a large generated CC0 sample payload.',
    '- Do not add, refresh, or expand this payload accidentally from an agent or CI run.',
    '- Existing tracked files are not deleted or moved without explicit human instruction naming files.',
    `- Set ${PUBLIC_SAMPLE_DOWNLOAD_OPT_IN_ENV}=1 only for an intentional sample-payload refresh.`,
].join('\n');

function shouldContinueWithPublicSampleDownload(): boolean {
    if (process.argv.includes(PRINT_ASSET_POLICY_FLAG)) {
        console.log(PUBLIC_SAMPLE_ASSET_POLICY);
        return false;
    }

    if (process.env[PUBLIC_SAMPLE_DOWNLOAD_OPT_IN_ENV] === '1') {
        return true;
    }

    console.error(PUBLIC_SAMPLE_ASSET_POLICY);
    console.error(`\nRefusing to write ${OUT_DIR}; set ${PUBLIC_SAMPLE_DOWNLOAD_OPT_IN_ENV}=1 to continue.`);
    process.exitCode = 1;
    return false;
}

// ─── Note name → MIDI ────────────────────────────────────────────────────

const NOTE_NAMES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function noteNameToMidi(name: string) {
    const m = name.match(/^([A-G])(b|#?)(\d+)$/);
    if (!m) {
        return null;
    }
    const [, letter, accidental, octStr] = m;
    if (letter === undefined || octStr === undefined) {
        return null;
    }
    const base = NOTE_NAMES[letter];
    if (base === undefined) {
        return null;
    }
    let semitone = base;
    if (accidental === '#') {
        semitone++;
    }
    if (accidental === 'b') {
        semitone--;
    }
    return (parseInt(octStr, 10) + 1) * 12 + semitone;
}

// ─── Parse filename → { midi, dynamic, rrPos } ───────────────────────────

function parseFilename(filename: string) {
    // Map Timpani arbitrary index to common timpani tuning and strip "Hit"
    if (filename.includes('Timpani1_Hit_')) {
        filename = filename.replace('Timpani1_Hit_', 'timpani_C2_');
    }
    if (filename.includes('Timpani2_Hit_')) {
        filename = filename.replace('Timpani2_Hit_', 'timpani_G2_');
    }
    if (filename.includes('Timpani3_Hit_')) {
        filename = filename.replace('Timpani3_Hit_', 'timpani_C3_');
    }
    if (filename.includes('Timpani4_Hit_')) {
        filename = filename.replace('Timpani4_Hit_', 'timpani_F3_');
    }
    if (filename.includes('Timpani5_Hit_')) {
        filename = filename.replace('Timpani5_Hit_', 'timpani_C4_');
    }

    const base = filename.replace('.wav', '');
    const parts = base.split('_');

    // Strip out generic descriptive parts like "Mid", "Close", "sus", "stac" that might be at the end.
    // Keep popping until we hit a note, a dynamic, or rr/numeric identifier.
    while (parts.length > 0) {
        const p = parts[parts.length - 1];
        if (!p) {
            break;
        }
        if (p.match(/^(v\d+|loud|soft|medium|p+?|f+?|m[pf]|rr\d+|\d+|[A-G][b#]?\d+)$/i)) {
            break;
        }
        parts.pop();
    }

    let rrPos = 0;
    const last = parts[parts.length - 1];
    if (last?.match(/^rr(\d+)$/i)) {
        rrPos = parseInt(last.replace(/^rr/i, ''), 10) - 1;
        parts.pop();
    } else if (last?.match(/^\d+$/)) {
        // Handle files like "ViolaEns_susvib_A3_v1_1.wav"
        rrPos = parseInt(last, 10) - 1;
        parts.pop();
    }

    const velPart = parts[parts.length - 1];
    let dynamic;
    if (velPart?.match(/^(v\d+|loud|soft|medium)$/i)) {
        dynamic = velPart.toLowerCase(); // v1, v2, v3...
        parts.pop();
    } else if (velPart && ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff'].includes(velPart)) {
        dynamic = velPart;
        parts.pop();
    } else {
        dynamic = 'v1';
    }

    const notePart = parts[parts.length - 1];
    if (!notePart) {
        return null;
    }
    const midi = noteNameToMidi(notePart);
    if (midi === null) {
        return null;
    }

    return { midi, dynamic, rrPos };
}

// ─── Download one file ───────────────────────────────────────────────────

async function allSamplesCached(directory: string, files: Set<string>): Promise<boolean> {
    for (const file of files) {
        if (!(await hasCompleteSample(join(directory, file)))) {
            return false;
        }
    }
    return true;
}

async function download(vscoPath: string, directory: string, filename: string, blobs: ReadonlyMap<string, string>) {
    const localPath = join(directory, filename);
    if (await hasCompleteSample(localPath)) {
        return 'cached';
    }
    const sourcePath = `${vscoPath}/${filename}`;
    const expected = blobs.get(sourcePath);
    if (!expected) {
        throw new Error('Sample absent from pinned upstream tree');
    }
    const encoded = sourcePath.split('/').map(encodeURIComponent).join('/');
    const url = `${RAW_BASE}/${encoded}`;
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`${res.status} ${url}`);
    }
    const sample = Buffer.from(await res.arrayBuffer());
    if (!completeWave(sample, sample.length)) {
        throw new Error('Incomplete or invalid WAV response');
    }
    if (gitObjectSha('blob', sample) !== expected) {
        throw new Error('Sample content differs from pinned upstream blob');
    }
    await publishDownload(directory, filename, sample);
    return 'downloaded';
}

// ─── Key range builder ──────────────────────────────────────────────────

function buildKeyRanges(sortedMidis: number[], [rangeMin, rangeMax]: [number, number]) {
    return sortedMidis.map((midi, i) => {
        const prev = sortedMidis[i - 1];
        const next = sortedMidis[i + 1];
        return {
            midi,
            loKey: prev !== undefined ? Math.round((prev + midi) / 2) + 1 : rangeMin,
            hiKey: next !== undefined ? Math.round((midi + next) / 2) : rangeMax,
        };
    });
}

// ─── Velocity layer builder ─────────────────────────────────────────────

// Named layers sit beside their conventional piano, mezzo and forte equivalents.
const DYN_ORDER = ['ppp', 'pp', 'soft', 'p', 'mp', 'medium', 'mf', 'f', 'loud', 'ff', 'fff'];

function dynamicRank(dynamic: string): number {
    return dynamic.startsWith('v') ? DYN_ORDER.length + Number(dynamic.slice(1)) : DYN_ORDER.indexOf(dynamic);
}

function velLayers(dynamics: string[]) {
    const sorted = [...new Set(dynamics)].sort((a, b) => dynamicRank(a) - dynamicRank(b) || a.localeCompare(b));
    if (sorted.length > 128) {
        throw new Error('More velocity layers than MIDI velocity values');
    }
    const n = sorted.length;
    return sorted.map((d, i) => ({
        dynamic: d,
        loVel: Math.round((i / n) * 127),
        hiVel: i < n - 1 ? Math.round(((i + 1) / n) * 127) - 1 : 127,
    }));
}

// ─── Process one articulation from a hardcoded file list ────────────────

async function processArt({
    blobs,
    files,
    vscoPath,
    artType,
    artId,
    loopMode,
    keyRange,
    outDir,
}: {
    blobs: ReadonlyMap<string, string>;
    files: string[];
    vscoPath: string;
    artType: string;
    artId: number;
    loopMode: string;
    keyRange: [number, number];
    outDir: string;
}) {
    const parsed = [];
    for (const filename of files) {
        const info = parseFilename(filename);
        if (info) {
            parsed.push({ ...info, filename });
        }
    }

    if (parsed.length === 0) {
        console.warn(`    ⚠️  No parseable files in ${artType}`);
        return null;
    }

    // Group by midi note
    const byNote = new Map<number, typeof parsed>();
    for (const p of parsed) {
        const samples = byNote.get(p.midi) ?? [];
        samples.push(p);
        byNote.set(p.midi, samples);
    }

    const allDynamics = parsed.map((p) => p.dynamic);
    const layers = velLayers(allDynamics);
    const sortedMidis = [...byNote.keys()].sort((a, b) => a - b);
    const ranges = buildKeyRanges(sortedMidis, keyRange);

    const zones = [];
    let dl = 0,
        cached = 0,
        errors = 0;

    for (const { midi, loKey, hiKey } of ranges) {
        const noteSamples = byNote.get(midi) || [];
        for (const layer of layers) {
            const rrSamples = noteSamples.filter((s) => s.dynamic === layer.dynamic).sort((a, b) => a.rrPos - b.rrPos);
            if (rrSamples.length === 0) {
                continue;
            }

            const rrLen = rrSamples.length;
            for (const sample of rrSamples) {
                let result;
                try {
                    result = await download(vscoPath, outDir, sample.filename, blobs);
                } catch (error) {
                    console.warn(
                        `      ✗ ${sample.filename}: ${error instanceof Error ? error.message : String(error)}`
                    );
                    errors++;
                    continue;
                }
                if (result === 'downloaded') {
                    dl++;
                } else {
                    cached++;
                }
                zones.push({
                    file: sample.filename,
                    rootNote: midi,
                    loKey,
                    hiKey,
                    loVel: layer.loVel,
                    hiVel: layer.hiVel,
                    rrPos: sample.rrPos,
                    rrLen,
                    micId: 0,
                    isRelease: false,
                    loopMode,
                    loopStart: 0,
                    loopEnd: 0,
                    loopCrossfade: 0,
                    gainDb: 0,
                    attack: ['sustain', 'tremolo'].includes(artType) ? 0.02 : 0.005,
                    decay: 0.1,
                    sustain: 1.0,
                    release: ['sustain', 'tremolo'].includes(artType) ? 0.5 : 0.15,
                });
            }
        }
    }

    console.log(
        `    ✓ ${zones.length} zones — ${dl} downloaded, ${cached} cached${errors > 0 ? `, ${errors} errors` : ''}`
    );
    if (errors || zones.length === 0) {
        return null;
    }
    return { type: artType, id: artId, zones };
}

// ─── Fetch file list via SFZ-free approach: built from common patterns ──

async function fetchFileList(vscoPath: string) {
    // SFZ-free approach: scrape the directory listing HTML from github directly.
    // This avoids the restrictive 60 req/hr API limit from api.github.com.
    const url = `https://github.com/sgossner/VSCO-2-CE/tree/${VSCO_REVISION}/${vscoPath.split('/').map(encodeURIComponent).join('/')}`;
    const res = await fetch(url);
    if (!res.ok) {
        if (res.status === 429) {
            return null;
        }
        console.warn(`    ⚠️  Failed to fetch HTML tree: ${res.status}`);
        return null;
    }
    const html = await res.text();
    const regex = new RegExp(`/sgossner/VSCO-2-CE/blob/${VSCO_REVISION}/([^"]+\\.wav)`, 'gi');
    const matches = [...html.matchAll(regex)];
    const uniqueFiles = new Set<string>();
    for (const match of matches) {
        const captured = match[1];
        if (captured === undefined) {
            continue;
        }
        const fullPath = decodeURIComponent(captured);
        const filename = fullPath.slice(vscoPath.length + 1);
        if (!fullPath.startsWith(`${vscoPath}/`) || !isSampleName(filename)) {
            throw new Error('Unexpected sample path in pinned directory listing');
        }
        uniqueFiles.add(filename);
    }
    return [...uniqueFiles];
}

// ─── Instrument definitions with all expected articulations ─────────────

const INSTRUMENTS: {
    id: string;
    keyRange: [number, number];
    articulations: { artType: string; artId: number; loopMode: string; vscoPath: string }[];
}[] = [
    {
        id: 'violin-1',
        keyRange: [55, 103],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Strings/Solo Violin/Arco Vib' },
            { artType: 'spiccato', artId: 7, loopMode: 'none', vscoPath: 'Strings/Solo Violin/spic' },
            { artType: 'pizzicato', artId: 10, loopMode: 'none', vscoPath: 'Strings/Solo Violin/Pizz' },
            { artType: 'tremolo', artId: 13, loopMode: 'forward', vscoPath: 'Strings/Solo Violin/Trem' },
        ],
    },
    {
        id: 'violin-2',
        keyRange: [55, 103],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Strings/Violin Section/susVib' },
            { artType: 'spiccato', artId: 7, loopMode: 'none', vscoPath: 'Strings/Violin Section/Spic' },
            { artType: 'pizzicato', artId: 10, loopMode: 'none', vscoPath: 'Strings/Violin Section/Pizz' },
            { artType: 'tremolo', artId: 13, loopMode: 'forward', vscoPath: 'Strings/Violin Section/Trem' },
        ],
    },
    {
        id: 'viola',
        keyRange: [48, 93],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Strings/Viola Section/susvib' },
            { artType: 'spiccato', artId: 7, loopMode: 'none', vscoPath: 'Strings/Viola Section/spic' },
            { artType: 'pizzicato', artId: 10, loopMode: 'none', vscoPath: 'Strings/Viola Section/pizz' },
        ],
    },
    {
        id: 'cello',
        keyRange: [36, 84],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Strings/Cello Section/susvib' },
            { artType: 'spiccato', artId: 7, loopMode: 'none', vscoPath: 'Strings/Cello Section/spic' },
            { artType: 'pizzicato', artId: 10, loopMode: 'none', vscoPath: 'Strings/Cello Section/pizzT' },
        ],
    },
    {
        id: 'double-bass',
        keyRange: [28, 67],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Strings/Solo Contrabass/SusVib' },
            { artType: 'pizzicato', artId: 10, loopMode: 'none', vscoPath: 'Strings/Solo Contrabass/Pizz' },
            { artType: 'spiccato', artId: 7, loopMode: 'none', vscoPath: 'Strings/Solo Contrabass/Spic' },
        ],
    },
    {
        id: 'trumpet',
        keyRange: [54, 82],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Brass/Trumpet/susvib' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Brass/Trumpet/stac' },
        ],
    },
    {
        id: 'horn',
        keyRange: [34, 77],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Brass/F Horn/sus' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Brass/F Horn/stac' },
        ],
    },
    {
        id: 'trombone',
        keyRange: [40, 72],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Brass/Tenor Trombone/sus' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Brass/Tenor Trombone/stac' },
        ],
    },
    {
        id: 'tuba',
        keyRange: [28, 60],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Brass/Tuba/sus' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Brass/Tuba/stac' },
        ],
    },
    {
        id: 'flute',
        keyRange: [60, 96],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Woodwinds/Flute/susvib' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Woodwinds/Flute/stac' },
        ],
    },
    {
        id: 'oboe',
        keyRange: [58, 91],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Woodwinds/Oboe/Sus' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Woodwinds/Oboe/Stacc' },
        ],
    },
    {
        id: 'clarinet',
        keyRange: [50, 91],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Woodwinds/Clarinet/susLong' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Woodwinds/Clarinet/stac' },
        ],
    },
    {
        id: 'bassoon',
        keyRange: [34, 75],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Woodwinds/Bassoon/sus' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Woodwinds/Bassoon/stac' },
        ],
    },
    {
        id: 'piccolo',
        keyRange: [74, 108],
        articulations: [
            { artType: 'sustain', artId: 0, loopMode: 'forward', vscoPath: 'Woodwinds/Piccolo/Sus' },
            { artType: 'staccato', artId: 8, loopMode: 'none', vscoPath: 'Woodwinds/Piccolo/Stac' },
        ],
    },
    {
        id: 'glockenspiel',
        keyRange: [72, 108],
        articulations: [{ artType: 'sustain', artId: 0, loopMode: 'none', vscoPath: 'Percussion/Glock' }],
    },
    {
        id: 'marimba',
        keyRange: [45, 96],
        articulations: [{ artType: 'sustain', artId: 0, loopMode: 'none', vscoPath: 'Percussion/Marimba' }],
    },
    {
        id: 'timpani',
        keyRange: [36, 57],
        articulations: [{ artType: 'sustain', artId: 0, loopMode: 'none', vscoPath: 'Percussion/Timpani' }],
    },
];

// ─── Main ────────────────────────────────────────────────────────────────

async function main() {
    if (!shouldContinueWithPublicSampleDownload()) {
        return;
    }

    console.log('🎻 Levain Sample Downloader (direct — no API rate limit)\n');
    const blobs = checkLevainUpstreamProof(resolve(import.meta.dirname, '..'), {
        source: LEVAIN_SOURCE,
        samples: [],
    });
    let incomplete = false;

    for (const { id, keyRange, articulations } of INSTRUMENTS) {
        const outDir = join(OUT_DIR, id);
        await mkdir(outDir, { recursive: true });

        const manifestPath = join(outDir, 'manifest.json');
        const resultArts = await readExistingArticulations(manifestPath, id);
        let changed = false;
        for (const art of articulations) {
            const index = resultArts.findIndex((entry) => entry.type === art.artType);
            const existing = resultArts[index];
            // Preserve opaque entries outside the direct downloader's zone format.
            if (existing && !Array.isArray(existing.zones)) {
                continue;
            }
            const files = await fetchFileList(art.vscoPath);
            if (!files) {
                console.warn(`    ⚠️  Rate limited, skipping`);
                incomplete = true;
                continue;
            }
            if (files.length === 0) {
                console.warn(`    ⚠️  No WAV files found`);
                incomplete = true;
                continue;
            }

            const expected = new Set(files.filter((file) => parseFilename(file) !== null));
            if (existing) {
                const current = recordedFiles(existing);
                if ([...current].some((file) => !expected.has(file))) {
                    console.warn(`Incomplete listing for ${id} ${art.artType}, preserving existing zones`);
                    incomplete = true;
                    continue;
                }
                if (current.size === expected.size && (await allSamplesCached(outDir, current))) {
                    continue;
                }
            }
            const result = await processArt({
                blobs,
                files,
                outDir,
                vscoPath: art.vscoPath,
                artType: art.artType,
                artId: art.artId,
                loopMode: art.loopMode,
                keyRange,
            });

            if (!result) {
                incomplete = true;
                continue;
            }
            changed = true;
            if (existing) {
                resultArts[index] = { ...existing, ...result };
            } else {
                resultArts.push(result);
            }
        }

        if (changed) {
            const manifest = {
                version: 1,
                instrumentId: id,
                sampleRate: 44100,
                micPositions: ['close'],
                articulations: resultArts,
            };
            await publishDownload(outDir, 'manifest.json', JSON.stringify(manifest, null, 2));
            console.log(`  📋 manifest.json written (${resultArts.length} articulations)`);
        }
    }

    if (incomplete) {
        console.log('\n⏳ Some articulations are incomplete.');
        console.log('   Re-run this script to complete the download.');
    } else {
        console.log('\n✅ All instruments complete!');
    }
}

main().catch((error) => {
    console.error('❌', error);
    process.exit(1);
});
