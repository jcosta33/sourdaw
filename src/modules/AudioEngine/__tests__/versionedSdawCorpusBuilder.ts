import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { exportSdawFile, mutateCrdtDoc, projectCrdtToStores } from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { tempoMapStore } from '#/modules/Transport/stores';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';

import { FIXTURE_SAMPLE_RATE, SYNTHETIC_AUDIO_BUILDERS } from '../../../../scripts/listening/syntheticAudioFixtures';
import {
    DEFAULT_MAX_RELEASE_BYTES,
    measureReleaseDirectoryBytes,
    RELEASE_MANIFEST_SCHEMA,
    RELEASES_INDEX_SCHEMA,
    type VersionedSdawProjectEntry,
    type VersionedSdawReleaseManifest,
    type VersionedSdawReleasesIndex,
} from '../../../../scripts/listening/versionedSdawContract';

import { getCorpusProjectDefinitions, type CorpusProjectDefinition } from './versionedSdawCorpusProjects';
import {
    bootRuntimePorts,
    DEFAULT_TOLERANCES,
    openVersionedSdawProject,
    projectIdForEntry,
    resetStoresForBuild,
    VERSIONED_SDAW_RELEASES_DIR,
    withHarnessEnvironment,
} from './versionedSdawProjects';

async function serializeCorpusProject(def: CorpusProjectDefinition, sampleRate: number): Promise<Uint8Array> {
    return withHarnessEnvironment(sampleRate, async () => {
        bootRuntimePorts();
        resetStoresForBuild();
        projectCrdtToStores({ resetProjections: true });

        mutateCrdtDoc<Record<string, unknown>>({
            id: 'root',
            changeFn: (document) => {
                document.projectMeta = { projectId: projectIdForEntry(def.id) };
            },
        });
        trackStore.set({ tracks: def.tracks, selectedTrackId: def.tracks[0]?.id ?? null, ghostClips: [] });
        midiStore.set(def.midi);
        automationStore.set({ lanes: def.automationLanes });
        takeLaneStore.set({ lanes: def.takeLanes });
        tempoMapStore.set({ changes: def.tempoChanges });
        sidechainStore.set({ routes: def.sidechainRoutes });
        for (const [deviceId, processors] of Object.entries(def.yeastRacks)) {
            setActiveYeastDevice(deviceId);
            yeastStore.set({ processors, uiLevel: 1 });
        }
        setActiveYeastDevice(null);
        flushAutomergeStorageWrites();

        const blob = exportSdawFile();
        return new Uint8Array(await blob.arrayBuffer());
    });
}

export async function buildVersionedSdawRelease(input: {
    version: string;
    soundRecordReason: string;
    releasesDir?: string;
    sampleRate?: number;
}): Promise<{
    manifest: VersionedSdawReleaseManifest;
    index: VersionedSdawReleasesIndex;
    releaseBytes: number;
    warningsByProject: Record<string, string[]>;
}> {
    const releasesDir = input.releasesDir ?? VERSIONED_SDAW_RELEASES_DIR;
    const sampleRate = input.sampleRate ?? FIXTURE_SAMPLE_RATE;
    const releaseDir = join(releasesDir, input.version);
    const audioDir = join(releaseDir, 'audio');
    mkdirSync(audioDir, { recursive: true });

    const wavBytesByName = new Map<string, Uint8Array>();
    for (const [fileName, synthesize] of Object.entries(SYNTHETIC_AUDIO_BUILDERS)) {
        const bytes = synthesize(sampleRate);
        wavBytesByName.set(`audio/${fileName}`, bytes);
        writeFileSync(join(audioDir, fileName), bytes);
    }

    const entries: VersionedSdawProjectEntry[] = [];
    const warningsByProject: Record<string, string[]> = {};

    for (const def of getCorpusProjectDefinitions()) {
        const sdawBytes = await serializeCorpusProject(def, sampleRate);
        writeFileSync(join(releaseDir, def.file), sdawBytes);

        const audioFiles: Record<string, Uint8Array> = {};
        for (const [bufferId, relPath] of Object.entries(def.audioFiles)) {
            const bytes = wavBytesByName.get(relPath);
            if (!bytes) {
                throw new Error(`Missing synthetic audio asset ${relPath} for ${def.id}`);
            }
            audioFiles[bufferId] = bytes;
        }

        const opened = await openVersionedSdawProject({
            projectId: projectIdForEntry(def.id),
            sdawBytes,
            audioFiles,
            renderDurationBeats: def.renderDurationBeats,
            sampleRate,
        });
        warningsByProject[def.id] = opened.warnings;

        entries.push({
            id: def.id,
            file: def.file,
            description: def.description,
            renderDurationBeats: def.renderDurationBeats,
            audioFiles: def.audioFiles,
            structure: opened.structure,
            sound: opened.sound,
            soundReason: def.soundReason,
        });
    }

    const manifest: VersionedSdawReleaseManifest = {
        schema: RELEASE_MANIFEST_SCHEMA,
        version: input.version,
        soundRecordReason: input.soundRecordReason,
        render: { sampleRate },
        tolerances: DEFAULT_TOLERANCES,
        projects: entries,
    };
    writeFileSync(join(releaseDir, 'manifest.json'), `${JSON.stringify(manifest, null, 4)}\n`);

    const releaseBytes = measureReleaseDirectoryBytes(releaseDir);
    if (releaseBytes > DEFAULT_MAX_RELEASE_BYTES) {
        throw new Error(
            `Release ${input.version} directory exceeds ${DEFAULT_MAX_RELEASE_BYTES} bytes (${releaseBytes} bytes).`
        );
    }

    const indexPath = join(releasesDir, 'manifest.json');
    const existingReleases = (() => {
        try {
            const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as { releases?: string[] };
            return Array.isArray(raw.releases) ? raw.releases : [];
        } catch {
            return [];
        }
    })();
    const releases = existingReleases.includes(input.version)
        ? existingReleases
        : [...existingReleases, input.version];
    const index: VersionedSdawReleasesIndex = {
        schema: RELEASES_INDEX_SCHEMA,
        maxReleaseBytes: DEFAULT_MAX_RELEASE_BYTES,
        releases,
    };
    mkdirSync(dirname(indexPath), { recursive: true });
    writeFileSync(indexPath, `${JSON.stringify(index, null, 4)}\n`);

    return { manifest, index, releaseBytes, warningsByProject };
}
