import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { getRuntimeActionTypes } from '#/modules/AiRuntime/useCases';

import { createTrack } from '../../models/Track';
import { getArrangementHandlers } from '../../useCases/getArrangementHandlers';
import { getTrackEligibility } from '../trackEligibility';
import { sanitizeTrackSnapshot } from '../trackSnapshotDecode';
import { defaultTrackState, trackStore } from '../trackStore';
import { defaultVcaGroupState, vcaGroupStore } from '../vcaGroupStore';

function source(path: string): string {
    return readFileSync(resolve(process.cwd(), path), 'utf8');
}

const LEGACY_VCA_ACTIONS = ['createVcaGroup', 'assignToVca', 'removeFromVca', 'setVcaGain'] as const;

describe('Canonical VCA track kind activation contract', () => {
    beforeEach(() => {
        trackStore.set(defaultTrackState);
        vcaGroupStore.set(defaultVcaGroupState);
    });

    it('includes vca in TrackKind, ProjectTrackKind, hydration schema, and trackStore sanitizer', () => {
        const trackModel = source('src/modules/Arrangement/models/Track.ts');
        const projectModel = source('src/modules/Project/models/ProjectData.ts');
        const projectStore = source('src/modules/Project/stores/arrangementStore.ts');
        const hydration = source('src/modules/Project/useCases/projectPersistence/helpers/isHydratableProjectData.ts');

        expect(trackModel.match(/export type TrackKind = ([^;]+);/)?.[1]).toBe(
            "'audio' | 'midi' | 'bus' | 'master' | 'folder' | 'vca'"
        );
        expect(projectModel.match(/export type ProjectTrackKind = ([^;]+);/)?.[1]).toBe(
            "'audio' | 'midi' | 'bus' | 'master' | 'folder' | 'vca'"
        );
        expect(projectStore.match(/export type ProjectTrackKind = ([^;]+);/)?.[1]).toBe(
            "'audio' | 'midi' | 'bus' | 'master' | 'folder' | 'vca'"
        );
        expect(hydration).toContain("['audio', 'midi', 'bus', 'master', 'folder', 'vca'].includes(String(value.kind))");

        const sanitized = sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'vca-1',
                    name: 'Drums VCA',
                    kind: 'vca',
                    gain: 0.75,
                    pan: 25,
                    armed: true,
                    outputId: 'master',
                    inputId: 'in-1',
                    vcaGroupId: 'other-vca',
                    clips: [
                        {
                            id: 'c1',
                            trackId: 'vca-1',
                            name: 'Illegal clip',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'audio',
                        },
                    ],
                    devices: [{ id: 'd1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
                    sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
                    midiFx: [{ id: 'm1', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
                },
            ],
            selectedTrackId: 'vca-1',
        });

        expect(sanitized.tracks).toHaveLength(1);
        const vca = sanitized.tracks[0]!;
        expect(vca.kind).toBe('vca');
        expect(vca.gain).toBe(0.75);
        expect(vca.pan).toBe(0);
        expect(vca.armed).toBe(false);
        expect(vca.outputId).toBe('');
        expect(vca.inputId).toBeNull();
        expect(vca.vcaGroupId).toBeNull();
        expect(vca.clips).toEqual([]);
        expect(vca.devices).toEqual([]);
        expect(vca.sends).toEqual([]);
        expect(vca.midiFx).toEqual([]);
    });

    it('wires legacy VCA migration into project hydration and CRDT load entry points', () => {
        const hydrationHelper = source(
            'src/modules/Project/useCases/projectPersistence/helpers/hydrateArrangementStoreFromProjectData.ts'
        );
        const loadProjectSource = source('src/modules/Project/useCases/projectPersistence/loadProject.ts');
        const applyMigrationSource = source(
            'src/modules/Project/useCases/projectPersistence/helpers/applyLegacyVcaGroupMigration.ts'
        );
        const loadMigrationSource = source(
            'src/modules/Project/useCases/projectPersistence/helpers/migrateLoadedLegacyVcaGroups.ts'
        );

        expect(hydrationHelper).toContain('applyLegacyVcaGroupMigration');
        expect(loadProjectSource).toContain('migrateLoadedLegacyVcaGroups');
        expect(applyMigrationSource).toContain('migrateLegacyVcaGroups');
        expect(loadMigrationSource).toContain('migrateLegacyVcaGroups');
        expect(applyMigrationSource).toContain('vcaTracksMigrated');
        expect(loadMigrationSource).toContain('vcaTracksMigrated');
    });

    it('enforces no-audio-path eligibility refusals on genuine typed vca tracks', () => {
        const vca = createTrack({ id: 'vca-1', name: 'VCA 1', kind: 'vca' });
        const eligibility = getTrackEligibility(vca.kind);

        expect(eligibility.acceptsClipAdd).toBe(false);
        expect(eligibility.acceptsClipUpdate).toBe(false);
        expect(eligibility.acceptsArm).toBe(false);
        expect(eligibility.acceptsRecording).toBe(false);
        expect(eligibility.acceptsDeviceAdd).toBe(false);
        expect(eligibility.acceptsDeviceUpdate).toBe(false);
        expect(eligibility.acceptsMidiFxAdd).toBe(false);
        expect(eligibility.acceptsMidiFxUpdate).toBe(false);
        expect(eligibility.acceptsInput).toBe(false);
        expect(eligibility.acceptsMonitoring).toBe(false);
        expect(eligibility.acceptsSend).toBe(false);
        expect(eligibility.acceptsOutput).toBe(false);
        expect(eligibility.acceptsRoutingEndpoint).toBe(false);
        expect(eligibility.acceptsFreeze).toBe(false);
        expect(eligibility.acceptsBounce).toBe(false);
        expect(eligibility.rendersTrackContent).toBe(false);
        expect(eligibility.createsLiveStrip).toBe(false);
        expect(eligibility.createsOfflineStrip).toBe(false);
        expect(eligibility.exportsStem).toBe(false);
    });

    it('retires legacy VCA write handlers and runtime actions while registering canonical setTrackVca', () => {
        const handlers = getArrangementHandlers() as Record<string, unknown>;
        for (const action of LEGACY_VCA_ACTIONS) {
            expect(handlers[action]).toBeUndefined();
        }
        expect(handlers.restoreLegacyVcaState).toBeUndefined();
        expect(handlers.setTrackVca).toBeDefined();

        const runtimeVcaActions = getRuntimeActionTypes().filter((action) => action.includes('Vca'));
        expect(runtimeVcaActions).toEqual(['setTrackVca']);
    });
});
