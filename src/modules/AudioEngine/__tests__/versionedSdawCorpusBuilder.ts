import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { exportSdawFile, mutateCrdtDoc, projectCrdtToStores } from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { tempoMapStore } from '#/modules/Transport/stores';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';

import { FIXTURE_SAMPLE_RATE, SYNTHETIC_AUDIO_BUILDERS } from '../../../../scripts/listening/syntheticAudioFixtures';
import {
    assertReleaseDirectoryWithinBudget,
    DEFAULT_MAX_RELEASE_BYTES,
    parseReleasesIndex,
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
        modulationStore.set({ modulators: def.modulators });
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

function readExistingReleases(indexPath: string): string[] {
    if (!existsSync(indexPath)) {
        return [];
    }
    const raw: unknown = JSON.parse(readFileSync(indexPath, 'utf8'));
    return parseReleasesIndex(raw).releases;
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

    const releaseBytes = assertReleaseDirectoryWithinBudget(releaseDir, DEFAULT_MAX_RELEASE_BYTES);

    const indexPath = join(releasesDir, 'manifest.json');
    const releases = [...readExistingReleases(indexPath)];
    if (!releases.includes(input.version)) {
        releases.push(input.version);
    }
    const index: VersionedSdawReleasesIndex = {
        schema: RELEASES_INDEX_SCHEMA,
        maxReleaseBytes: DEFAULT_MAX_RELEASE_BYTES,
        releases,
    };
    mkdirSync(dirname(indexPath), { recursive: true });
    writeFileSync(indexPath, `${JSON.stringify(index, null, 4)}\n`);

    return { manifest, index, releaseBytes, warningsByProject };
}
