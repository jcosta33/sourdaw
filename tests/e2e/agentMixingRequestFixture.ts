import { type Page } from '@playwright/test';

export type FixtureSubjects = { drumsId: string; bassId: string; deviceId: string; trimId: string; sectionId: string };

export async function projectTruth(page: Page) {
    return page.evaluate(async () => {
        const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const command: typeof import('../../src/modules/Command/stores') =
            await import('/src/modules/Command/stores/index.ts');
        const history: typeof import('../../src/modules/CrdtDocument/stores') =
            await import('/src/modules/CrdtDocument/stores/index.ts');
        const tracks: typeof import('../../src/modules/Arrangement/stores') =
            await import('/src/modules/Arrangement/stores/index.ts');
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        crdt.settlePendingProjectWritesAndCaptureRevision();
        const pcm = [];
        for (const track of tracks.trackStore.value?.tracks ?? []) {
            for (const clip of track.clips) {
                if (clip.audioBufferId === undefined) {
                    continue;
                }
                const buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
                if (buffer === null) {
                    throw new Error('A real source buffer disappeared.');
                }
                const hashes = [];
                for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                    const samples = buffer.getChannelData(channel);
                    const hash = await crypto.subtle.digest(
                        'SHA-256',
                        new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
                    );
                    hashes.push(
                        Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('')
                    );
                }
                pcm.push({ id: clip.audioBufferId, hashes });
            }
        }
        return {
            revision: crdt.captureProjectRevision(),
            document: JSON.stringify(crdt.getCrdtDoc('root')),
            undo: JSON.stringify(command.undoHistoryStore.value),
            history: JSON.stringify(history.actionHistoryStore.value),
            pcm,
        };
    });
}

export async function fixtureState(page: Page, subjects: FixtureSubjects) {
    return page.evaluate(async ({ drumsId, bassId, deviceId, trimId, sectionId }) => {
        const stores: typeof import('../../src/modules/Arrangement/stores') =
            await import('/src/modules/Arrangement/stores/index.ts');
        const arrangement: typeof import('../../src/modules/Arrangement/useCases') =
            await import('/src/modules/Arrangement/useCases/index.ts');
        const project: typeof import('../../src/modules/Project/stores') =
            await import('/src/modules/Project/stores/index.ts');
        const section = stores.markerStore.value?.sections.find((entry) => entry.id === sectionId);
        const projectId = project.projectStore.value?.projectId;
        if (section === undefined || projectId === undefined) {
            throw new Error('Missing genuine fixture identity.');
        }
        return {
            projectId,
            tracks: [drumsId, bassId].map((id) => {
                const track = stores.trackStore.value?.tracks.find((entry) => entry.id === id);
                if (track === undefined) {
                    throw new Error('Missing genuine fixture track.');
                }
                return {
                    id: track.id,
                    name: track.name,
                    gain: track.gain,
                    clips: track.clips.map((clip) => ({ id: clip.id, audioBufferId: clip.audioBufferId })),
                    devices: track.devices.map((device) => ({ id: device.id, type: device.type })),
                };
            }),
            section: { id: section.id, name: section.name, startBeat: section.startBeat, endBeat: section.endBeat },
            levels: [deviceId, trimId].map((id) => arrangement.getEligibleDeviceParameterValues(id)?.['gain-level']),
        };
    }, subjects);
}

export async function seedMixingFixture(page: Page): Promise<FixtureSubjects> {
    return page.evaluate(async () => {
        const command: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        const audio: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const crdt: typeof import('../../src/modules/CrdtDocument/useCases') =
            await import('/src/modules/CrdtDocument/useCases/index.ts');
        const drumsId = crypto.randomUUID();
        const bassId = crypto.randomUUID();
        const deviceId = crypto.randomUUID();
        const trimId = crypto.randomUUID();
        const sectionId = crypto.randomUUID();
        for (const [id, name, gain] of [
            [drumsId, 'Drums', 0.8],
            [bassId, 'Bass', 0.4],
        ] as const) {
            await command.executeAppAction({ type: 'addTrack', payload: { id, name, kind: 'audio' } });
            const arrangement: typeof import('../../src/modules/Arrangement/stores') =
                await import('/src/modules/Arrangement/stores/index.ts');
            const currentTrack = arrangement.trackStore.value?.tracks.find((track) => track.id === id);
            if (currentTrack === undefined) {
                throw new Error('Missing the genuine seeded track.');
            }
            const expectedGain = currentTrack.gain;
            await command.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: id, gain, expectedGain },
            });
            const updatedTrack = arrangement.trackStore.value?.tracks.find((track) => track.id === id);
            if (updatedTrack?.gain !== gain) {
                throw new Error('The typed gain action did not update the genuine track.');
            }
            const rate = 48_000;
            const buffer = new AudioBuffer({ numberOfChannels: 2, sampleRate: rate, length: rate * 2 });
            for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                const samples = buffer.getChannelData(channel);
                for (let frame = 0; frame < samples.length; frame++) {
                    const seconds = frame / rate;
                    const envelope = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.73 * seconds);
                    samples[frame] = 0.2 * envelope * Math.sin(2 * Math.PI * (550 * seconds + 180 * seconds * seconds));
                }
            }
            const audioBufferId = audio.cacheAudioBuffer({ buffer });
            await command.executeAppAction({
                type: 'addClip',
                payload: {
                    trackId: id,
                    name: `${name} sine`,
                    type: 'audio',
                    startBeat: 0,
                    endBeat: 4,
                    audioBufferId,
                },
            });
        }
        await command.executeAppAction({
            type: 'addDevice',
            payload: { trackId: drumsId, deviceId, deviceType: 'builtin-gain' },
        });
        await command.executeAppAction({
            type: 'addSection',
            payload: { sectionId, name: 'Chorus', startBeat: 0, endBeat: 4 },
        });
        await command.executeAppAction({
            type: 'addDevice',
            payload: { trackId: drumsId, deviceId: trimId, deviceType: 'builtin-gain' },
        });
        const transport: typeof import('../../src/modules/Transport/useCases') =
            await import('/src/modules/Transport/useCases/index.ts');
        transport.setLoopRegion(0, 4);
        crdt.settlePendingProjectWritesAndCaptureRevision();
        return { drumsId, bassId, deviceId, trimId, sectionId };
    });
}
