#!/usr/bin/env node
/**
 * download-levain-samples-direct.mjs
 *
 * Downloads VSCO-2-CE samples as pinned Git blobs
 * WITHOUT using the GitHub API (no rate limiting).
 *
 * Source: https://github.com/sgossner/VSCO-2-CE
 * License: CC0 (public domain — no attribution required)
 *
 * Requires Git.
 *
 * Usage:
 *   node scripts/download-levain-samples-direct.ts --print-asset-policy
 *   SOURDAW_ALLOW_PUBLIC_SAMPLE_DOWNLOAD=1 node scripts/download-levain-samples-direct.ts
 */

import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { checkLevainUpstreamProof } from './checkLevainUpstreamProof.ts';
import {
    allSamplesCached,
    downloadSample,
    createLevainBlobReader,
    isSampleName,
    publishDownload,
    readExistingManifest,
    preserveAuthoredZones,
    pinnedDirectFiles,
    hasCompleteRecordedFiles,
    recordedFiles,
} from './levainDownloadFiles.ts';
import { LEVAIN_SOURCE } from './levainSource.ts';

const VSCO_REVISION = LEVAIN_SOURCE.revision;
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
        if (p.match(/^(v\d+|loud|soft|medium|p+?|f+?|m[pf]|r{1,2}\d+|\d+|[A-G][b#]?\d+)$/i)) {
            break;
        }
        parts.pop();
    }

    let rrPos = 0;
    const last = parts[parts.length - 1];
    if (last?.match(/^r{1,2}(\d+)$/i)) {
        rrPos = parseInt(last.replace(/^r{1,2}/i, ''), 10) - 1;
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

function buildKeyRanges(sortedMidis: number[], [rangeMin, rangeMax]: [number, number]) {
    return sortedMidis.map((midi, i) => {
        const prev = sortedMidis[i - 1];
        const next = sortedMidis[i + 1];
        return {
            midi,
            loKey:
                prev !== undefined ? Math.min(Math.round((prev + midi) / 2), midi - 1) + 1 : Math.min(rangeMin, midi),
            hiKey: next !== undefined ? Math.min(Math.round((midi + next) / 2), next - 1) : Math.max(rangeMax, midi),
        };
    });
}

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
    if (sorted.length === 128) {
        return sorted.map((dynamic, velocity) => ({ dynamic, loVel: velocity, hiVel: velocity }));
    }
    const n = sorted.length;
    return sorted.map((d, i) => ({
        dynamic: d,
        loVel: Math.round((i / n) * 127),
        hiVel: i < n - 1 ? Math.round(((i + 1) / n) * 127) - 1 : 127,
    }));
}

export async function processArt({
    blobs,
    files,
    vscoPath,
    artType,
    artId,
    loopMode,
    keyRange,
    outDir,
    readBlob,
}: {
    blobs: ReadonlyMap<string, string>;
    files: string[];
    vscoPath: string;
    artType: string;
    artId: number;
    loopMode: string;
    keyRange: [number, number];
    outDir: string;
    readBlob: (id: string) => Promise<Buffer>;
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
            const rrSamples = noteSamples
                .filter((s) => s.dynamic === layer.dynamic)
                .sort((a, b) => a.rrPos - b.rrPos || a.filename.localeCompare(b.filename, 'en'));
            if (rrSamples.length === 0) {
                continue;
            }

            const rrLen = rrSamples.length;
            for (const [rrPos, sample] of rrSamples.entries()) {
                let result;
                try {
                    result = await downloadSample(vscoPath, outDir, sample.filename, blobs, readBlob);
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
                    rrPos,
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

async function main() {
    if (!shouldContinueWithPublicSampleDownload()) {
        return;
    }

    const reader = createLevainBlobReader();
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
        const prior = await readExistingManifest(manifestPath, id);
        const resultArts = prior.articulations;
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
            const pinned = pinnedDirectFiles(blobs, art.vscoPath, (file) => parseFilename(file) !== null);
            if (expected.size !== pinned.size || [...expected].some((file) => !pinned.has(file))) {
                console.warn(`Incomplete listing for ${id} ${art.artType}, preserving existing zones`);
                incomplete = true;
                continue;
            }
            const complete = existing && hasCompleteRecordedFiles(existing, expected);
            if (existing) {
                const current = recordedFiles(existing);
                if ([...current].some((file) => !expected.has(file))) {
                    console.warn(`Incomplete listing for ${id} ${art.artType}, preserving existing zones`);
                    incomplete = true;
                    continue;
                }
                if (complete && (await allSamplesCached(outDir, current, art.vscoPath, blobs))) {
                    continue;
                }
            }
            let result;
            try {
                result = await processArt({
                    blobs,
                    readBlob: reader.readBlob,
                    files,
                    outDir,
                    vscoPath: art.vscoPath,
                    artType: art.artType,
                    artId: art.artId,
                    loopMode: art.loopMode,
                    keyRange,
                });
            } finally {
                await reader.close();
            }

            if (!result) {
                incomplete = true;
                continue;
            }
            if (complete) {
                continue;
            }
            changed = true;
            if (existing) {
                resultArts[index] = { ...existing, ...result, zones: preserveAuthoredZones(existing, result.zones) };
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
                ...prior.metadata,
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error('❌', error);
        process.exit(1);
    });
}
