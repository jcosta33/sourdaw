import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    compareAcousticMeasurement,
    measureAcousticReference,
    type AcousticReferenceMeasurement,
    type AcousticTolerances,
} from '../../../../scripts/listening/bandLoudnessMetrics';
import {
    measureReleaseDirectoryBytes,
    compareProjectStructure,
    parseReleaseManifest,
    parseReleasesIndex,
    type ProjectStructureSnapshot,
} from '../../../../scripts/listening/versionedSdawContract';

import { openVersionedSdawProject, projectIdForEntry, VERSIONED_SDAW_RELEASES_DIR } from './versionedSdawProjects';

const indexRaw: unknown = JSON.parse(readFileSync(join(VERSIONED_SDAW_RELEASES_DIR, 'manifest.json'), 'utf8'));
const releasesIndex = parseReleasesIndex(indexRaw);

function loadReleaseManifest(version: string) {
    const releaseDir = join(VERSIONED_SDAW_RELEASES_DIR, version);
    const raw: unknown = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'));
    return { releaseDir, manifest: parseReleaseManifest(raw) };
}

const sampleBaseline: AcousticReferenceMeasurement = {
    durationSeconds: 4,
    sampleRate: 48_000,
    integratedLufs: -14.0,
    truePeakDbtp: -3.0,
    perSecondDbfs: [-16.0, -15.5, -16.2, -15.8],
    perBandDbfs: { low: -18.0, mid: -20.0, high: -30.0 },
};

const sampleTolerances: AcousticTolerances = {
    integratedLufsDb: 0.25,
    truePeakDb: 0.25,
    perSecondDb: 0.5,
    perBandDb: 0.5,
};

describe('versioned .sdaw project sound and structure regression', () => {
    for (const version of releasesIndex.releases) {
        describe(`release ${version}`, () => {
            const { releaseDir, manifest } = loadReleaseManifest(version);

            it('enforces the per-release byte cap and non-empty sound record reasons', () => {
                expect(manifest.version).toBe(version);
                expect(manifest.soundRecordReason.trim().length).toBeGreaterThan(0);
                expect(measureReleaseDirectoryBytes(releaseDir)).toBeLessThanOrEqual(releasesIndex.maxReleaseBytes);
                for (const project of manifest.projects) {
                    expect(project.soundReason.trim().length).toBeGreaterThan(0);
                }
            });

            for (const entry of manifest.projects) {
                it(`opens ${entry.file} and matches structure and acoustic baselines`, async () => {
                    const sdawBytes = new Uint8Array(readFileSync(join(releaseDir, entry.file)));
                    const audioFiles: Record<string, Uint8Array> = {};
                    for (const [bufferId, relativePath] of Object.entries(entry.audioFiles)) {
                        audioFiles[bufferId] = new Uint8Array(readFileSync(join(releaseDir, relativePath)));
                    }

                    const opened = await openVersionedSdawProject({
                        projectId: projectIdForEntry(entry.id),
                        sdawBytes,
                        audioFiles,
                        renderDurationBeats: entry.renderDurationBeats,
                        sampleRate: manifest.render.sampleRate,
                    });

                    expect(compareProjectStructure(opened.structure, entry.structure)).toEqual([]);
                    expect(compareAcousticMeasurement(opened.sound, entry.sound, manifest.tolerances)).toEqual([]);
                });
            }
        });
    }
});

describe('versioned .sdaw regression failure sensitivity', () => {
    it('flags structural drift across tracks, parameters, automation, tempo, take lanes, sidechain, and yeast', () => {
        const { manifest } = loadReleaseManifest('0.1.0');
        const byId = new Map(manifest.projects.map((project) => [project.id, project]));
        const drumsAndBass = structuredClone(byId.get('drums-and-bass')!.structure);
        const vocal = structuredClone(byId.get('vocal')!.structure);
        const synths = structuredClone(byId.get('synths')!.structure);
        const mix = structuredClone(byId.get('mix')!.structure);

        const missingTrack: ProjectStructureSnapshot = {
            ...drumsAndBass,
            tracks: drumsAndBass.tracks.slice(0, -1),
        };
        expect(compareProjectStructure(missingTrack, drumsAndBass).join('\n')).toContain('tracks.length');

        const alteredParam = structuredClone(drumsAndBass);
        alteredParam.tracks[2]!.devices[0]!.parameterValues['filter-cutoff'] = 440;
        expect(compareProjectStructure(alteredParam, drumsAndBass).join('\n')).toContain(
            'parameterValues.filter-cutoff'
        );

        const missingAutomation: ProjectStructureSnapshot = {
            ...drumsAndBass,
            automationLanes: drumsAndBass.automationLanes.slice(0, 1),
        };
        expect(compareProjectStructure(missingAutomation, drumsAndBass).join('\n')).toContain(
            'automationLanes.length'
        );

        const alteredTempo = structuredClone(drumsAndBass);
        alteredTempo.tempoEvents[1]!.bpm = 140;
        expect(compareProjectStructure(alteredTempo, drumsAndBass).join('\n')).toContain('tempoEvents[1].bpm');

        const alteredTakeComp = structuredClone(vocal);
        alteredTakeComp.takeLanes[0]!.compRegionCount = 1;
        expect(compareProjectStructure(alteredTakeComp, vocal).join('\n')).toContain('takeLanes[0].compRegionCount');

        const missingSidechain: ProjectStructureSnapshot = { ...mix, sidechainRoutes: [] };
        expect(compareProjectStructure(missingSidechain, mix).join('\n')).toContain('sidechainRoutes.length');

        const alteredYeast = structuredClone(synths);
        alteredYeast.yeastRacks[0]!.processorTypes = [];
        expect(compareProjectStructure(alteredYeast, synths).join('\n')).toContain(
            'yeastRacks[0].processorTypes.length'
        );
    });

    it('flags acoustic divergence beyond tolerance for LUFS, true peak, per-second, per-band, and null LUFS', () => {
        const shiftedSecond: AcousticReferenceMeasurement = {
            ...sampleBaseline,
            perSecondDbfs: [-14.8, -15.5, -16.2, -15.8],
        };
        expect(compareAcousticMeasurement(shiftedSecond, sampleBaseline, sampleTolerances).join('\n')).toContain(
            'perSecondDbfs[0]'
        );

        const tiltedBand: AcousticReferenceMeasurement = {
            ...sampleBaseline,
            perBandDbfs: { ...sampleBaseline.perBandDbfs, high: -27.5 },
        };
        expect(compareAcousticMeasurement(tiltedBand, sampleBaseline, sampleTolerances).join('\n')).toContain(
            'perBandDbfs.high'
        );

        const louderLufs: AcousticReferenceMeasurement = { ...sampleBaseline, integratedLufs: -13.1 };
        expect(compareAcousticMeasurement(louderLufs, sampleBaseline, sampleTolerances).join('\n')).toContain(
            'integratedLufs'
        );

        const hotterPeak: AcousticReferenceMeasurement = { ...sampleBaseline, truePeakDbtp: -2.1 };
        expect(compareAcousticMeasurement(hotterPeak, sampleBaseline, sampleTolerances).join('\n')).toContain(
            'truePeakDbtp'
        );

        const nullLufs: AcousticReferenceMeasurement = { ...sampleBaseline, integratedLufs: null };
        expect(compareAcousticMeasurement(nullLufs, sampleBaseline, sampleTolerances).join('\n')).toContain(
            'integratedLufs'
        );

        const shorterSeries: AcousticReferenceMeasurement = {
            ...sampleBaseline,
            perSecondDbfs: [-16.0, -15.5],
        };
        expect(compareAcousticMeasurement(shorterSeries, sampleBaseline, sampleTolerances).join('\n')).toContain(
            'perSecondDbfs.length'
        );
    });

    it('rejects non-finite audio and manifests missing sound reasons or exceeding maxReleaseBytes', () => {
        const badSignal = new Float32Array(48_000);
        badSignal[100] = Number.NaN;
        expect(() => measureAcousticReference([badSignal], badSignal.length, 48_000)).toThrow('non-finite');

        const { manifest } = loadReleaseManifest('0.1.0');
        expect(() => parseReleaseManifest({ ...manifest, soundRecordReason: '   ' })).toThrow('soundRecordReason');
        const withoutProjectReason = structuredClone(manifest);
        withoutProjectReason.projects[0]!.soundReason = '';
        expect(() => parseReleaseManifest(withoutProjectReason)).toThrow('soundReason');

        const tempDir = mkdtempSync(join(tmpdir(), 'sdaw-size-cap-'));
        try {
            writeFileSync(join(tempDir, 'oversized.bin'), new Uint8Array(1024));
            expect(measureReleaseDirectoryBytes(tempDir)).toBeGreaterThan(512);
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
