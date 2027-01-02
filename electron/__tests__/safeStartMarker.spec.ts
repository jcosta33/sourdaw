import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSafeStartMarkerStore } from '../safeStartMarker.js';

const tempDirs: string[] = [];

const makeMarkerPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sourdaw-safe-start-'));
    tempDirs.push(dir);
    return join(dir, 'nested', 'safe-start-marker.json');
};

describe('safeStartMarker', () => {
    let currentTime = 1_700_000_000_000;
    const now = (): number => {
        currentTime += 100;
        return currentTime;
    };

    beforeEach(() => {
        currentTime = 1_700_000_000_000;
    });

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('reports no crash marker when no marker file exists on disk', () => {
        const markerPath = makeMarkerPath();
        const store = createSafeStartMarkerStore({ markerPath, now });

        expect(store.getLaunchState()).toEqual({
            crashMarker: null,
            requestedByLaunch: false,
        });
    });

    it('surfaces requestedByLaunch when configured at startup', () => {
        const markerPath = makeMarkerPath();
        const store = createSafeStartMarkerStore({ markerPath, requestedByLaunch: true, now });

        expect(store.getLaunchState()).toEqual({
            crashMarker: null,
            requestedByLaunch: true,
        });
    });

    it('persists project-open state atomically and clears it when ended cleanly', () => {
        const markerPath = makeMarkerPath();
        const store = createSafeStartMarkerStore({ markerPath, now });

        store.beginProjectOpen({ projectId: 'proj-1', projectName: 'Midnight Dub' });
        expect(existsSync(markerPath)).toBe(true);

        const reloadedAfterCrash = createSafeStartMarkerStore({ markerPath, now });
        expect(reloadedAfterCrash.getLaunchState()).toEqual({
            crashMarker: {
                version: 1,
                startedAtMs: 1_700_000_000_100,
                projectOpen: true,
                projectId: 'proj-1',
                projectName: 'Midnight Dub',
                loadingPlugins: [],
            },
            requestedByLaunch: false,
        });

        store.endProjectOpen();
        expect(existsSync(markerPath)).toBe(false);

        const reloadedClean = createSafeStartMarkerStore({ markerPath, now });
        expect(reloadedClean.getLaunchState()).toEqual({
            crashMarker: null,
            requestedByLaunch: false,
        });
    });

    it('tracks concurrent plugin loads and keeps the marker until all plugins and project open settle', () => {
        const markerPath = makeMarkerPath();
        const store = createSafeStartMarkerStore({ markerPath, now });

        store.beginProjectOpen({ projectId: 'proj-2', projectName: 'Session Two' });
        store.beginPluginLoad({
            instanceId: 'inst-a',
            pluginId: 'com.vendor.synth',
            pluginName: 'Vendor Synth',
        });
        store.beginPluginLoad({
            instanceId: 'inst-b',
            pluginId: 'com.vendor.reverb',
            pluginName: 'Vendor Reverb',
        });

        const midLoadCrash = createSafeStartMarkerStore({ markerPath, now });
        expect(midLoadCrash.getLaunchState().crashMarker).toEqual({
            version: 1,
            startedAtMs: 1_700_000_000_100,
            projectOpen: true,
            projectId: 'proj-2',
            projectName: 'Session Two',
            loadingPlugins: [
                { instanceId: 'inst-a', pluginId: 'com.vendor.synth', pluginName: 'Vendor Synth' },
                { instanceId: 'inst-b', pluginId: 'com.vendor.reverb', pluginName: 'Vendor Reverb' },
            ],
        });

        store.endPluginLoad('inst-a');
        store.endProjectOpen();
        expect(existsSync(markerPath)).toBe(true);

        const remainingPluginCrash = createSafeStartMarkerStore({ markerPath, now });
        expect(remainingPluginCrash.getLaunchState().crashMarker).toEqual({
            version: 1,
            startedAtMs: 1_700_000_000_100,
            projectOpen: false,
            projectId: 'proj-2',
            projectName: 'Session Two',
            loadingPlugins: [{ instanceId: 'inst-b', pluginId: 'com.vendor.reverb', pluginName: 'Vendor Reverb' }],
        });

        store.endPluginLoad('inst-b');
        expect(existsSync(markerPath)).toBe(false);
    });

    it('synthesizes a fallback crash marker when the on-disk marker is truncated or corrupt JSON', () => {
        const markerPath = makeMarkerPath();
        const writer = createSafeStartMarkerStore({ markerPath, now });
        writer.beginProjectOpen({ projectId: 'seed' });
        writeFileSync(markerPath, '{"version":1,"projectOpen":tr', 'utf8');

        const store = createSafeStartMarkerStore({ markerPath, now });
        expect(store.getLaunchState()).toEqual({
            crashMarker: {
                version: 1,
                startedAtMs: 1_700_000_000_200,
                projectOpen: true,
                loadingPlugins: [],
            },
            requestedByLaunch: false,
        });
    });

    it('synthesizes a fallback crash marker when the on-disk marker has an unsupported version', () => {
        const markerPath = makeMarkerPath();
        const writer = createSafeStartMarkerStore({ markerPath, now });
        writer.beginProjectOpen({ projectId: 'seed' });
        writeFileSync(markerPath, JSON.stringify({ version: 99, startedAtMs: 42, projectOpen: false }), 'utf8');

        const store = createSafeStartMarkerStore({ markerPath, now });
        expect(store.getLaunchState().crashMarker).toEqual({
            version: 1,
            startedAtMs: 1_700_000_000_200,
            projectOpen: true,
            loadingPlugins: [],
        });
    });

    it('dismissLaunchState clears pending state and unlinks stale markers, but preserves active markers', () => {
        const markerPath = makeMarkerPath();
        const priorRun = createSafeStartMarkerStore({ markerPath, now });
        priorRun.beginProjectOpen({ projectId: 'crashed-proj', projectName: 'Crashed' });

        const launchStore = createSafeStartMarkerStore({ markerPath, requestedByLaunch: true, now });
        expect(launchStore.getLaunchState().crashMarker?.projectId).toBe('crashed-proj');
        expect(launchStore.getLaunchState().requestedByLaunch).toBe(true);

        launchStore.dismissLaunchState();
        expect(launchStore.getLaunchState()).toEqual({ crashMarker: null, requestedByLaunch: false });
        expect(existsSync(markerPath)).toBe(false);

        launchStore.beginProjectOpen({ projectId: 'live-proj', projectName: 'Live' });
        const rawBeforeDismiss = readFileSync(markerPath, 'utf8');
        launchStore.dismissLaunchState();
        expect(existsSync(markerPath)).toBe(true);
        expect(readFileSync(markerPath, 'utf8')).toBe(rawBeforeDismiss);
    });

    it('notes Shift-at-boot only before startup is dismissed or a project opens', () => {
        const markerPath = makeMarkerPath();
        const storeBeforeDismiss = createSafeStartMarkerStore({ markerPath, now });
        storeBeforeDismiss.noteLaunchSafeStartRequested();
        expect(storeBeforeDismiss.getLaunchState().requestedByLaunch).toBe(true);

        storeBeforeDismiss.dismissLaunchState();
        storeBeforeDismiss.noteLaunchSafeStartRequested();
        expect(storeBeforeDismiss.getLaunchState().requestedByLaunch).toBe(false);

        const storeBeforeProject = createSafeStartMarkerStore({ markerPath, now });
        storeBeforeProject.beginProjectOpen({ projectId: 'proj-3' });
        storeBeforeProject.endProjectOpen();
        storeBeforeProject.noteLaunchSafeStartRequested();
        expect(storeBeforeProject.getLaunchState().requestedByLaunch).toBe(false);
    });

    it('promoteActiveMarkerOnRendererCrash promotes active project and loading plugins and clears live tracking', () => {
        const markerPath = makeMarkerPath();
        const store = createSafeStartMarkerStore({ markerPath, now });

        store.promoteActiveMarkerOnRendererCrash();
        expect(store.getLaunchState().crashMarker).toBeNull();

        store.beginProjectOpen({ projectId: 'proj-rc', projectName: 'Renderer Crash' });
        store.beginPluginLoad({
            instanceId: 'inst-rc',
            pluginId: 'vst3:crasher',
            pluginName: 'Crasher',
        });

        store.promoteActiveMarkerOnRendererCrash();

        expect(existsSync(markerPath)).toBe(true);
        expect(store.getLaunchState()).toEqual({
            crashMarker: {
                version: 1,
                startedAtMs: 1_700_000_000_100,
                projectOpen: true,
                projectId: 'proj-rc',
                projectName: 'Renderer Crash',
                loadingPlugins: [{ instanceId: 'inst-rc', pluginId: 'vst3:crasher', pluginName: 'Crasher' }],
            },
            requestedByLaunch: false,
        });

        store.dismissLaunchState();
        expect(existsSync(markerPath)).toBe(false);
        expect(store.getLaunchState().crashMarker).toBeNull();
    });

    it('clears stale boot project identity when idle so a mid-session plugin crash is not misattributed', () => {
        const markerPath = makeMarkerPath();
        const store = createSafeStartMarkerStore({ markerPath, now });

        store.beginProjectOpen({ projectId: 'proj-boot', projectName: 'Old Boot Project' });
        store.endProjectOpen();
        expect(existsSync(markerPath)).toBe(false);

        store.beginPluginLoad({
            instanceId: 'inst-mid',
            pluginId: 'vst3:mid',
            pluginName: 'MidSessionSynth',
        });

        const reloadedMidSession = createSafeStartMarkerStore({ markerPath, now });
        expect(reloadedMidSession.getLaunchState().crashMarker).toEqual({
            version: 1,
            startedAtMs: 1_700_000_000_200,
            projectOpen: false,
            loadingPlugins: [{ instanceId: 'inst-mid', pluginId: 'vst3:mid', pluginName: 'MidSessionSynth' }],
        });
    });

    it('retains getLastCrashMarker across dismissLaunchState and beginProjectOpen for diagnostic reports', () => {
        const markerPath = makeMarkerPath();
        const priorRun = createSafeStartMarkerStore({ markerPath, now });
        priorRun.beginProjectOpen({ projectId: 'proj-crash', projectName: 'Private Song' });
        priorRun.beginPluginLoad({
            instanceId: 'inst-crash',
            pluginId: 'vst3:faulty',
            pluginName: 'FaultySynth',
        });

        const launchStore = createSafeStartMarkerStore({ markerPath, now });
        expect(launchStore.getLastCrashMarker()?.loadingPlugins).toEqual([
            { instanceId: 'inst-crash', pluginId: 'vst3:faulty', pluginName: 'FaultySynth' },
        ]);

        launchStore.dismissLaunchState();
        expect(launchStore.getLaunchState().crashMarker).toBeNull();
        expect(launchStore.getLastCrashMarker()?.loadingPlugins).toEqual([
            { instanceId: 'inst-crash', pluginId: 'vst3:faulty', pluginName: 'FaultySynth' },
        ]);

        launchStore.beginProjectOpen({ projectId: 'proj-next', projectName: 'Next Song' });
        expect(launchStore.getLastCrashMarker()?.startedAtMs).toBe(1_700_000_000_100);
        expect(launchStore.getLastCrashMarker()?.loadingPlugins).toEqual([
            { instanceId: 'inst-crash', pluginId: 'vst3:faulty', pluginName: 'FaultySynth' },
        ]);

        launchStore.beginPluginLoad({
            instanceId: 'inst-live-crash',
            pluginId: 'vst3:midfault',
            pluginName: 'MidFault',
        });
        launchStore.promoteActiveMarkerOnRendererCrash();
        expect(launchStore.getLastCrashMarker()?.loadingPlugins).toEqual([
            { instanceId: 'inst-live-crash', pluginId: 'vst3:midfault', pluginName: 'MidFault' },
        ]);
    });

    it('promotes a mid-session plugin crash into getLastCrashMarker after a clean start', () => {
        const markerPath = makeMarkerPath();
        const store = createSafeStartMarkerStore({ markerPath, now });

        expect(store.getLastCrashMarker()).toBeNull();

        store.beginPluginLoad({
            instanceId: 'inst-clean-mid',
            pluginId: 'clap:com.example.mid',
            pluginName: 'CleanMidCrash',
        });
        store.promoteActiveMarkerOnRendererCrash();

        expect(store.getLastCrashMarker()).toEqual({
            version: 1,
            startedAtMs: 1_700_000_000_100,
            projectOpen: false,
            loadingPlugins: [
                {
                    instanceId: 'inst-clean-mid',
                    pluginId: 'clap:com.example.mid',
                    pluginName: 'CleanMidCrash',
                },
            ],
        });
    });
});
