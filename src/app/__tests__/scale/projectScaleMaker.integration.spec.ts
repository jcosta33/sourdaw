import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import {
    createCrdtDoc,
    prepareExternalProjectDocument,
    projectCrdtToStores,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';

import { createScaleProjectPlan } from '../../../../scripts/project-scale/projectPlan';

import { buildScaleProject, writeScaleProjectBundle } from './buildScaleProject';
import { installNodeRuntimeShims } from './nodeShims';
import { bootScaleRuntimePorts, resetScaleStores, teardownScaleRuntimePorts } from './runtimePorts';

describe('project-scale deterministic maker', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('produces identical plans for the same (trackCount, seed) and varies across seeds', () => {
        const planA = createScaleProjectPlan({ trackCount: 10, seed: 11028, durationBeats: 16 });
        const planB = createScaleProjectPlan({ trackCount: 10, seed: 11028, durationBeats: 16 });
        const planDifferentSeed = createScaleProjectPlan({ trackCount: 10, seed: 42424, durationBeats: 16 });

        expect(planA).toEqual(planB);
        expect(planA).not.toEqual(planDifferentSeed);
    });

    it('mixes audio and instrument tracks with clips, >=2 devices, sends, and automation', () => {
        const plan = createScaleProjectPlan({ trackCount: 8, seed: 11028, durationBeats: 16 });

        expect(plan.buses).toHaveLength(2);
        expect(plan.tracks).toHaveLength(8);

        const audioTracks = plan.tracks.filter((track) => track.kind === 'audio');
        const midiTracks = plan.tracks.filter((track) => track.kind === 'midi');
        expect(audioTracks.length).toBeGreaterThan(0);
        expect(midiTracks.length).toBeGreaterThan(0);

        const distinctGains = new Set(plan.tracks.map((track) => track.gain));
        expect(distinctGains.size).toBeGreaterThan(1);

        for (const track of plan.tracks) {
            expect(track.deviceTypes.length).toBeGreaterThanOrEqual(2);
            expect(track.sends.length).toBeGreaterThanOrEqual(1);
            expect(track.clips.length).toBeGreaterThanOrEqual(2);
            expect(track.clips.length).toBeLessThanOrEqual(4);
            expect(track.automationLanes.length).toBeGreaterThanOrEqual(1);
            for (const lane of track.automationLanes) {
                expect(lane.points.length).toBeGreaterThanOrEqual(3);
            }
        }

        for (const midiTrack of midiTracks) {
            for (const clip of midiTrack.clips) {
                expect(clip.type).toBe('midi');
                if (clip.type !== 'midi') {
                    throw new Error(`Expected midi clip, got ${clip.type}`);
                }
                expect(clip.notes.length).toBeGreaterThanOrEqual(4);
            }
        }
    });

    it('builds through real app commands, exports .sdaw + WAVs, and reopens intact', async () => {
        const built = await buildScaleProject({ trackCount: 6, seed: 11028, durationBeats: 8 });

        expect(built.sdawBytes.byteLength).toBeGreaterThan(0);
        expect(built.loadTimeMs).toBeGreaterThanOrEqual(0);
        expect(built.memory.rssBytes).toBeGreaterThan(0);

        const tempDir = mkdtempSync(join(tmpdir(), 'sourdaw-scale-bundle-'));
        tempDirs.push(tempDir);
        const written = writeScaleProjectBundle(tempDir, built);
        const savedSdaw = readFileSync(written.sdawPath);
        expect(savedSdaw.byteLength).toBe(built.sdawBytes.byteLength);
        const riffHeader = new TextDecoder().decode(built.audioFiles.bass.subarray(0, 4));
        expect(riffHeader).toBe('RIFF');

        const restoreShims = installNodeRuntimeShims();
        try {
            bootScaleRuntimePorts();
            resetScaleStores(built.projectId, 'Reopen Verify', built.plan.tempoBpm);
            flushAutomergeStorageWrites();

            removeCrdtDoc('root');
            createCrdtDoc('root');
            resetScaleStores(built.projectId, 'Reopen Verify', built.plan.tempoBpm);
            flushAutomergeStorageWrites();

            const prepared = await prepareExternalProjectDocument(built.sdawBytes, built.projectId);
            const committed = await prepared.commit({ isQuietAtSwitch: () => true });
            expect(committed.status).toBe('replaced');
            if (committed.status !== 'replaced') {
                throw new Error(`Expected replaced commit status, got ${committed.status}`);
            }
            await committed.finalize();
            projectCrdtToStores({ resetProjections: true });

            const tracks = trackStore.value?.tracks ?? [];
            const reopenedBuses = tracks.filter((track) => track.kind === 'bus');
            const reopenedAudio = tracks.filter((track) => track.kind === 'audio');
            const reopenedMidi = tracks.filter((track) => track.kind === 'midi');
            expect(reopenedBuses).toHaveLength(2);
            expect(reopenedAudio).toHaveLength(3);
            expect(reopenedMidi).toHaveLength(3);

            for (const track of [...reopenedAudio, ...reopenedMidi]) {
                expect(track.devices.length).toBeGreaterThanOrEqual(2);
                expect(track.sends.length).toBeGreaterThanOrEqual(1);
                expect(track.clips.length).toBeGreaterThanOrEqual(2);
            }
            expect((automationStore.value?.lanes ?? []).length).toBe(6);
            const midiClipIds = reopenedMidi.flatMap((track) => track.clips.map((clip) => clip.id));
            for (const clipId of midiClipIds) {
                expect((midiStore.value?.notesByClipId[clipId] ?? []).length).toBeGreaterThanOrEqual(4);
            }
        } finally {
            await teardownScaleRuntimePorts();
            restoreShims();
        }
    });

    it('isolates AudioContext and OfflineAudioContext shims and restores prior descriptors', () => {
        const originalAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
        const originalOfflineAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext');

        const restoreDescriptor = (key: PropertyKey, descriptor: PropertyDescriptor | undefined): void => {
            if (descriptor) {
                Object.defineProperty(globalThis, key, descriptor);
                return;
            }
            Reflect.deleteProperty(globalThis, key);
        };

        class MinimalAudioContext {}
        class MinimalOfflineAudioContext {}

        try {
            Object.defineProperty(globalThis, 'AudioContext', {
                configurable: true,
                writable: true,
                value: MinimalAudioContext,
            });
            Object.defineProperty(globalThis, 'OfflineAudioContext', {
                configurable: true,
                writable: true,
                value: MinimalOfflineAudioContext,
            });

            const priorAudioDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
            const priorOfflineDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext');

            const restoreCase1 = installNodeRuntimeShims();
            try {
                const audioCtx = new globalThis.AudioContext();
                const offlineCtx = new globalThis.OfflineAudioContext(2, 128, 48_000);
                expect(typeof audioCtx.createStereoPanner).toBe('function');
                expect(typeof audioCtx.createWaveShaper).toBe('function');
                expect(typeof offlineCtx.createStereoPanner).toBe('function');
                expect(typeof offlineCtx.createWaveShaper).toBe('function');
            } finally {
                restoreCase1();
            }

            expect(Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')).toEqual(priorAudioDescriptor);
            expect(Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext')).toEqual(priorOfflineDescriptor);

            Reflect.deleteProperty(globalThis, 'AudioContext');
            expect(Object.hasOwn(globalThis, 'AudioContext')).toBe(false);

            Object.defineProperty(globalThis, 'OfflineAudioContext', {
                configurable: true,
                writable: true,
                value: MinimalOfflineAudioContext,
            });
            const priorOfflineOnlyDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext');

            const restoreCase2 = installNodeRuntimeShims();
            try {
                expect(Object.hasOwn(globalThis, 'AudioContext')).toBe(false);
                const offlineCtx = new globalThis.OfflineAudioContext(2, 128, 48_000);
                expect(typeof offlineCtx.createStereoPanner).toBe('function');
                expect(typeof offlineCtx.createWaveShaper).toBe('function');
            } finally {
                restoreCase2();
            }

            expect(Object.hasOwn(globalThis, 'AudioContext')).toBe(false);
            expect(Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext')).toEqual(
                priorOfflineOnlyDescriptor
            );
        } finally {
            restoreDescriptor('AudioContext', originalAudioContext);
            restoreDescriptor('OfflineAudioContext', originalOfflineAudioContext);
        }
    });
});
