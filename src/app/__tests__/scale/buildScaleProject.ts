import { createHash } from 'node:crypto';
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
} from '../../../../scripts/listening/syntheticAudioFixtures';
import {
    type BuildScaleProjectOptions,
    type BuiltScaleProject,
    type WrittenScaleProjectBundle,
} from '../../../../scripts/project-scale/builderContract';
import { captureMemorySnapshot } from '../../../../scripts/project-scale/metrics';
import {
    createScaleProjectPlan,
    DEFAULT_DURATION_BEATS,
    DEFAULT_SCALE_SEED,
    type ScaleAudioAssetKey,
    type ScaleAutomationLanePlan,
    type ScaleBusPlan,
    type ScaleClipPlan,
    type ScaleProjectPlan,
    type ScaleTrackPlan,
} from '../../../../scripts/project-scale/projectPlan';

import { installNodeRuntimeShims } from './nodeShims';
import { bootScaleRuntimePorts, resetScaleStores, teardownScaleRuntimePorts } from './runtimePorts';

export type { BuildScaleProjectOptions, BuiltScaleProject, WrittenScaleProjectBundle };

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

async function applyBusPlan(bus: ScaleBusPlan): Promise<void> {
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

async function applyTrackClips(trackId: string, clips: readonly ScaleClipPlan[]): Promise<void> {
    for (const clip of clips) {
        if (clip.type === 'audio') {
            await runCommand({
                type: 'addClip',
                payload: {
                    id: clip.id,
                    trackId,
                    name: clip.name,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    type: 'audio',
                    audioBufferId: `scale-asset-${clip.audioAssetKey}`,
                },
            });
            continue;
        }
        await runCommand({
            type: 'addClip',
            payload: {
                id: clip.id,
                trackId,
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

async function applyTrackAutomation(trackId: string, lanes: readonly ScaleAutomationLanePlan[]): Promise<void> {
    for (const lane of lanes) {
        await runCommand({
            type: 'addAutomationLane',
            payload: {
                trackId,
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

async function applyTrackPlan(track: ScaleTrackPlan): Promise<void> {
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
    await applyTrackClips(track.id, track.clips);
    await applyTrackAutomation(track.id, track.automationLanes);
}

async function applyPlanThroughCommands(plan: ScaleProjectPlan): Promise<void> {
    for (const bus of plan.buses) {
        await applyBusPlan(bus);
    }
    for (const track of plan.tracks) {
        await applyTrackPlan(track);
    }
}

function deriveScaleProjectId(trackCount: number, seed: number): string {
    const hex = createHash('sha256').update(`sourdaw-scale-${trackCount}-${seed}`).digest('hex');
    const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 3) | 8).toString(16);
    const timeLow = hex.slice(0, 8);
    const timeMid = hex.slice(8, 12);
    const timeHiAndVersion = `8${hex.slice(13, 16)}`;
    const clockSeq = `${variant}${hex.slice(17, 20)}`;
    const node = hex.slice(20, 32);
    return `${timeLow}-${timeMid}-${timeHiAndVersion}-${clockSeq}-${node}`;
}

export async function buildScaleProject({
    trackCount,
    seed = DEFAULT_SCALE_SEED,
    durationBeats = DEFAULT_DURATION_BEATS,
}: BuildScaleProjectOptions): Promise<BuiltScaleProject> {
    const plan = createScaleProjectPlan({ trackCount, seed, durationBeats });
    const projectId = deriveScaleProjectId(plan.trackCount, plan.seed);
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

export function writeScaleProjectBundle(outDir: string, built: BuiltScaleProject): WrittenScaleProjectBundle {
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
