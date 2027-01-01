import { afterEach, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { removeCrdtDoc, resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';
import { captureCrumbsEngine, retireCrumbsProjectSessions, syncCrumbsNativeInstances } from '#/modules/Crumbs/useCases';

import { createCrumbsSampleProjectAccess } from '../createCrumbsSampleProjectAccess';

const TRACK_ID = 'reset-crumbs-track';
const DEVICE_ID = 'reset-crumbs-device';
const SAMPLE_PATH = '/reset/sample.wav';

let stopSync: (() => void) | undefined;
let sampleAccess: ReturnType<typeof createCrumbsSampleProjectAccess> | undefined;

afterEach(() => {
    stopSync?.();
    stopSync = undefined;
    retireCrumbsProjectSessions();
    sampleAccess?.dispose();
    sampleAccess = undefined;
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    removeCrdtDoc('root');
    configureAutomergeStoragePort(null);
});

function savedCrumbsDeviceState(): Track['devices'][number]['deviceState'] {
    return {
        version: 1,
        data: {
            mode: 'drum',
            activeSample: {
                sampleId: 2,
                sampleRate: 48_000,
                channels: 1,
                frameCount: 2_000,
                durationSecs: 2_000 / 48_000,
                detectedRoot: 60,
                detectedBpm: null,
                category: 'tonal',
                filePath: SAMPLE_PATH,
                fileName: 'sample.wav',
            },
        },
    };
}

it('resumes Crumbs session hydration for a device added after a destructive authority reset', async () => {
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Outgoing project');
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    sampleAccess = createCrumbsSampleProjectAccess();
    stopSync = syncCrumbsNativeInstances();

    resetCrdtProjectAuthority('Replacement project');

    trackStore.set({
        tracks: [
            {
                id: TRACK_ID,
                name: 'Sampler',
                devices: [
                    {
                        id: DEVICE_ID,
                        name: 'Crumbs',
                        type: 'builtin-crumbs',
                        bypassed: false,
                        parameterValues: {},
                        deviceState: savedCrumbsDeviceState(),
                    },
                ],
            } as unknown as Track,
        ],
        selectedTrackId: null,
        ghostClips: [],
    });

    await vi.waitFor(() => {
        // `device: null` prevents a project-truth fallback from masking a blocked session gate.
        expect(captureCrumbsEngine({ deviceId: DEVICE_ID, device: null })).toEqual({
            mode: 'drum',
            filePath: SAMPLE_PATH,
        });
    });
});
