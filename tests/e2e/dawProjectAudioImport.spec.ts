import { env } from 'node:process';

import { type Page } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { setupWorkspace, wait_for_launch_first_paint, wait_for_workspace_ready } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const TITLE = 'DAWproject media acceptance';
const TRACK = 'Stereo asset track';
const CLIP = 'Stereo asset clip';
const SAMPLE_RATE = 48_000;
const FRAMES = 24_000;
const MISSING_WARNING =
    'DAWproject warning 1/1: Audio for Clip "Stereo asset clip" on "Stereo asset track" could not be loaded. Dismiss to read the next warning.';

function buildStereoWav(): Buffer {
    const dataSize = FRAMES * 4;
    const wav = Buffer.alloc(44 + dataSize);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + dataSize, 4);
    wav.write('WAVE', 8);
    wav.write('fmt ', 12);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(SAMPLE_RATE, 24);
    wav.writeUInt32LE(SAMPLE_RATE * 4, 28);
    wav.writeUInt16LE(4, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataSize, 40);

    for (let frame = 0; frame < FRAMES; frame += 1) {
        const firstHalf = frame < FRAMES / 2;
        wav.writeInt16LE(firstHalf ? 8192 : -4096, 44 + frame * 4);
        wav.writeInt16LE(firstHalf ? -16384 : 12288, 46 + frame * 4);
    }
    return wav;
}

function buildArchive(withAudio: boolean): Buffer {
    const projectXml = `<Project version="1.0">
    <Application name="Sourdaw QA" version="1.0"/>
    <Transport><Tempo value="120"/><TimeSignature numerator="4" denominator="4"/></Transport>
    <Structure><Track id="stereo" name="${TRACK}" contentType="audio"><Channel id="stereo-channel"/></Track></Structure>
    <Arrangement timeUnit="beats"><Lanes timeUnit="beats"><Clips track="stereo">
        <Clip time="2" duration="1" name="${CLIP}"><Audio><File path="audio/stereo.wav"/></Audio></Clip>
    </Clips></Lanes></Arrangement>
</Project>`;
    const entries: Record<string, Uint8Array> = {
        'project.xml': strToU8(projectXml),
        'metadata.xml': strToU8(`<MetaData><Title>${TITLE}</Title></MetaData>`),
    };
    if (withAudio) {
        entries['audio/stereo.wav'] = buildStereoWav();
    }
    return Buffer.from(zipSync(entries, { level: 0, mtime: new Date(2000, 0, 1) }));
}

async function readImportedClip(page: Page) {
    const input = {
        entry: ENTRY,
        trackName: TRACK,
        clipName: CLIP,
        transitionFrame: 12_000,
        expectedPcm: [
            { before: 8192 / 32768, after: -4096 / 32768 },
            { before: -16384 / 32768, after: 12288 / 32768 },
        ],
    };
    return page.evaluate(async ({ entry, trackName, clipName, transitionFrame, expectedPcm }) => {
        const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entry);
        const track = arrangement.trackStore.value?.tracks.find((item) => item.name === trackName);
        const clip = track?.clips.find((item) => item.name === clipName);
        if (!clip) {
            return { clipCount: track?.clips.length, clip: null, bufferId: null, source: null };
        }

        const clipState = {
            clipCount: track?.clips.length,
            clip: {
                name: clip.name,
                type: clip.type,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
            },
            bufferId: clip.audioBufferId ?? null,
        };
        if (!clipState.bufferId) {
            return { ...clipState, source: null };
        }

        const buffer = audio.getCachedAudioBuffer({ bufferId: clipState.bufferId });
        if (!buffer) {
            return { ...clipState, source: null };
        }

        const firstMismatches = Array.from({ length: buffer.numberOfChannels }, (_, channel) => {
            const pattern = expectedPcm.at(channel);
            if (!pattern) {
                return { frame: 0, received: null, expected: null };
            }
            const samples = buffer.getChannelData(channel);
            for (let frame = 0; frame < samples.length; frame += 1) {
                const received = samples[frame];
                const expected = frame < transitionFrame ? pattern.before : pattern.after;
                if (received !== expected) {
                    return { frame, received: received ?? null, expected };
                }
            }
            return null;
        });
        return {
            ...clipState,
            source: {
                channels: buffer.numberOfChannels,
                sampleRate: buffer.sampleRate,
                frames: buffer.length,
                firstMismatches,
            },
        };
    }, input);
}

for (const withAudio of [true, false]) {
    const assetDescription = withAudio ? 'embedded stereo PCM' : 'a missing audio asset';
    test(`DAWproject import preserves clip placement with ${assetDescription}`, async ({ page }) => {
        await setupWorkspace(page);
        await wait_for_launch_first_paint(page);
        const chooser = page.waitForEvent('filechooser');
        await page.locator('#launch-import-dawproject').click();
        const fileChooser = await chooser;
        await fileChooser.setFiles({
            name: 'stereo-asset.dawproject',
            mimeType: 'application/zip',
            buffer: buildArchive(withAudio),
        });
        await wait_for_workspace_ready(page);
        await expect(page.getByTestId('project-name')).toHaveText(TITLE);
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        await expect(trackList.getByText(TRACK, { exact: true })).toBeVisible();
        await page.getByRole('button', { name: /^(Notices|\d+ new notices?)$/ }).click();
        const history = page.getByRole('list', { name: 'Notifications' });
        await expect(history.getByText(`Imported ${TITLE} (2 tracks)`, { exact: true })).toBeVisible();
        const expectedClip = {
            clipCount: 1,
            clip: { name: CLIP, type: 'audio', startBeat: 2, endBeat: 3 },
        };
        await expect.poll(() => readImportedClip(page)).toMatchObject(expectedClip);

        const imported = await readImportedClip(page);
        if (withAudio) {
            expect(imported.bufferId).toEqual(expect.any(String));
            expect(imported.source).toEqual({
                channels: 2,
                sampleRate: SAMPLE_RATE,
                frames: FRAMES,
                firstMismatches: [null, null],
            });
        } else {
            expect(imported.bufferId).toBeNull();
            expect(imported.source).toBeNull();
        }

        const warnings = history.getByText(/^DAWproject warning/);
        if (withAudio) {
            await expect(warnings).toHaveCount(0);
        } else {
            await expect(warnings).toHaveText(MISSING_WARNING);
        }
    });
}
