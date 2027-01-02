import { type Frame, type Page } from '@playwright/test';

import { expect } from '../e2eTest';

export async function expectNewMidiClip(surface: Page | Frame, trackName: string): Promise<void> {
    const trigger = surface.getByTestId('playback-options');
    await trigger.click();
    await expect(surface.getByRole('dialog', { name: 'Playback options' })).toBeVisible();
    await surface.getByRole('button', { name: 'Clips in the Timeline' }).click();

    const clips = surface.getByRole('listbox', { name: 'Timeline clips' });
    const escapedTrackName = trackName.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const clipName = new RegExp(`^New midi clip, ${escapedTrackName}, MIDI clip, start beat .+, end beat .+$`, 'i');
    await expect(clips.getByRole('option', { name: clipName })).toBeVisible();

    await clips.press('Escape');
    await expect(clips).not.toBeVisible();
    await surface.getByRole('button', { name: 'Clips in the Timeline' }).press('Escape');
    await expect(surface.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}
