import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    exportSdawFile,
    prepareExternalProjectDocument,
    projectCrdtToStores,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import {
    synthesizeBassLineWav,
    synthesizeMixKickWav,
    synthesizeMixPadWav,
    synthesizeSynthChordWav,
    synthesizeVocalTakeAWav,
} from '../listening/syntheticAudioFixtures';

import { captureMemorySnapshot, type MemorySnapshot } from './metrics';
import { installNodeRuntimeShims } from './nodeShims';
import {
    createScaleProjectPlan,
    DEFAULT_DURATION_BEATS,
    DEFAULT_SCALE_SEED,
    type ScaleAudioAssetKey,
    type ScaleProjectPlan,
} from './projectPlan';
import { bootScaleRuntimePorts, resetScaleStores, teardownScaleRuntimePorts } from './runtimePorts';

export type BuildScaleProjectOptions = {
    trackCount: number;
    seed?: number;
    durationBeats?: number;
};

export type BuiltScaleProject = {
    plan: ScaleProjectPlan;
    projectId: string;
    sdawBytes: Uint8Array;
    audioFiles: Readonly<Record<ScaleAudioAssetKey, Uint8Array>>;
    loadTimeMs: number;
    memory: MemorySnapshot;
};

function buildAudioFiles(sampleRate: number): Readonly<Record<ScaleAudioAssetKey, Uint8Array>> {
    return {
        bass: synthesizeBassLineWav(sampleRate),
        'vocal-a': synthesizeVocalTakeAWav(sampleRate),
        chord: synthesizeSynthChordWav(sampleRate),
        kick: synthesizeMixKickWav(sampleRate),
        pad: synthesizeMixPadWav(sampleRate),
    };
}

async function runCommand(action: AppAction): Promise<void> {
    try {
        await executeAppAction(action);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Scale project command "${action.type}" failed: ${detail}`, { cause: error });
    }
}

async function applyPlanThroughCommands(plan: ScaleProjectPlan): Promise<void> {
    for (const bus of plan.buses) {
        await runCommand({
            type: 'createBus',
            payload: { busId: bus.id, name: bus.name, initialGain: bus.gain },
        });
        for (let devIdx = 0; devIdx < bus.deviceTypes.length; devIdx += 1) {
            const deviceType = bus.deviceTypes[devIdx];
            if (!deviceType) {
                continue;
            }
            await runCommand({
                type: 'addDevice',
                payload: { trackId: bus.id, deviceType, deviceId: `${bus.id}-dev-${devIdx + 1}` },
            });
        }
    }

    for (const track of plan.tracks) {
        await runCommand({
            type: 'addTrack',
            payload: { id: track.id, name: track.name, kind: track.kind, select: false, withoutDefaultDevice: true },
        });
        const liveTrack = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
        if (!liveTrack) {
            throw new Error(`Track ${track.id} was not committed by addTrack`);
        }
        await runCommand({
            type: 'setTrackGain',
            payload: { trackId: track.id, gain: track.gain, expectedGain: liveTrack.gain },
        });
        await runCommand({
            type: 'setTrackPan',
            payload: { trackId: track.id, pan: track.pan, expectedPan: liveTrack.pan },
        });
        for (let devIdx = 0; devIdx < track.deviceTypes.length; devIdx += 1) {
            const deviceType = track.deviceTypes[devIdx];
            if (!deviceType) {
                continue;
            }
            await runCommand({
                type: 'addDevice',
                payload: { trackId: track.id, deviceType, deviceId: `${track.id}-dev-${devIdx + 1}` },
            });
        }
        for (const send of track.sends) {
            await runCommand({
                type: 'addSend',
                payload: {
                    trackId: track.id,
                    busId: send.busId,
                    level: send.level,
                    preFader: send.preFader,
                    expectedAbsent: true,
                },
            });
        }
        for (const clip of track.clips) {
            if (clip.type === 'audio') {
                await runCommand({
                    type: 'addClip',
                    payload: {
                        id: clip.id,
                        trackId: track.id,
                        name: clip.name,
                        startBeat: clip.startBeat,
                        endBeat: clip.endBeat,
                        type: 'audio',
                        audioBufferId: `scale-asset-${clip.audioAssetKey}`,
                    },
                });
            } else {
                await runCommand({
                    type: 'addClip',
                    payload: {
                        id: clip.id,
                        trackId: track.id,
                        name: clip.name,
                        startBeat: clip.startBeat,
                        endBeat: clip.endBeat,
                        type: 'midi',
                    },
                });
                await runCommand({
                    type: 'addNotes',
                    payload: {
                        clipId: clip.id,
                        notes: clip.notes.map((note) => ({
                            id: note.id,
                            pitch: note.pitch,
                            startBeat: note.startBeat,
                            duration: note.duration,
                            velocity: note.velocity,
                        })),
                    },
                });
            }
        }
        for (const lane of track.automationLanes) {
            await runCommand({
                type: 'addAutomationLane',
                payload: {
                    trackId: track.id,
                    parameterId: lane.parameterId,
                    parameterName: lane.parameterName,
                    laneId: lane.id,
                },
            });
            for (const point of lane.points) {
                await runCommand({
                    type: 'addAutomationPoint',
                    payload: {
                        laneId: lane.id,
                        pointId: point.id,
                        beat: point.beat,
                        value: point.value,
                        curve: 'linear',
                    },
                });
            }
        }
    }
}

export async function buildScaleProject({
    trackCount,
    seed = DEFAULT_SCALE_SEED,
    durationBeats = DEFAULT_DURATION_BEATS,
}: BuildScaleProjectOptions): Promise<BuiltScaleProject> {
    const plan = createScaleProjectPlan({ trackCount, seed, durationBeats });
    const projectId = `sourdaw-scale-${plan.trackCount}-${plan.seed}`;
    const restoreShims = installNodeRuntimeShims();

    try {
        bootScaleRuntimePorts();
        resetScaleStores(projectId, `Scale Tier ${plan.trackCount}`, plan.tempoBpm);
        flushAutomergeStorageWrites();

        await applyPlanThroughCommands(plan);
        flushAutomergeStorageWrites();

        const sdawBlob = exportSdawFile();
        const sdawBytes = new Uint8Array(await sdawBlob.arrayBuffer());

        removeCrdtDoc('root');
        createCrdtDoc('root');
        resetScaleStores(projectId, `Scale Tier ${plan.trackCount}`, plan.tempoBpm);
        flushAutomergeStorageWrites();

        const loadStartMs = performance.now();
        const prepared = await prepareExternalProjectDocument(sdawBytes, projectId);
        const committed = await prepared.commit({ isQuietAtSwitch: () => true });
        if (committed.status !== 'replaced') {
            const reason = committed.status === 'refused' ? committed.reason : committed.status;
            throw new Error(`Failed to reopen exported .sdaw project ${projectId}: ${reason}`);
        }
        await committed.finalize();
        projectCrdtToStores({ resetProjections: true });
        const loadTimeMs = performance.now() - loadStartMs;

        return {
            plan,
            projectId,
            sdawBytes,
            audioFiles: buildAudioFiles(plan.sampleRate),
            loadTimeMs,
            memory: captureMemorySnapshot(),
        };
    } finally {
        await teardownScaleRuntimePorts();
        restoreShims();
    }
}

export function writeScaleProjectBundle(
    outDir: string,
    built: BuiltScaleProject
): { sdawPath: string; planPath: string; audioDir: string } {
    const audioDir = join(outDir, 'audio');
    mkdirSync(audioDir, { recursive: true });

    const sdawPath = join(outDir, `tier-${built.plan.trackCount}.sdaw`);
    const planPath = join(outDir, 'plan.json');
    writeFileSync(sdawPath, built.sdawBytes);
    writeFileSync(planPath, `${JSON.stringify(built.plan, null, 2)}\n`, 'utf8');
    for (const [assetKey, wavBytes] of Object.entries(built.audioFiles)) {
        writeFileSync(join(audioDir, `${assetKey}.wav`), wavBytes);
    }

    return { sdawPath, planPath, audioDir };
}
