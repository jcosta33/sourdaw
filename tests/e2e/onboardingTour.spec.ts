import { env } from 'node:process';

import { type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { test, expect } from './e2eTest';
import { enable_direct_e2e_viewport, launch_new_project } from './e2eUtils';

const HYDRATION_ENTRY = isBuiltE2eShardRun(env)
    ? '/e2e/persisted-hydration.js'
    : '/tests/e2e/persistedHydrationEntry.ts';

/**
 * `wd:onboarding-completed` stays absent to reproduce a genuine first-run
 * profile: only the alpha notice is pre-dismissed (it isn't what this spec is
 * about), so the real auto-trigger fires — start the tour once a project is
 * initialized and has at least one track. A brand-new project already carries a
 * "Master" track, so the tour opens as soon as the workspace mounts, with no
 * bypass and no manual start call from the test.
 */
async function setup_fresh_onboarding_workspace(page: Page): Promise<void> {
    const alphaDismissed = superjsonStringify(true);

    await enable_direct_e2e_viewport(page);
    await page.addInitScript(
        ({ alphaDismissed: dismissed }) => {
            if (!window.sessionStorage.getItem('onboarding-test-initialized')) {
                window.localStorage.clear();
                window.localStorage.setItem('sourdaw-alpha-notice-dismissed', dismissed);
                window.sessionStorage.setItem('onboarding-test-initialized', '1');
            }
        },
        { alphaDismissed }
    );

    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
}

test.describe('Onboarding tour (fresh profile, no bypass)', () => {
    test.beforeEach(async ({ page }) => {
        await setup_fresh_onboarding_workspace(page);
        await launch_new_project(page);
    });

    test('An un-dismissed profile auto-starts the tour on its first step', async ({ page }) => {
        const tour = page.getByRole('dialog', { name: 'Onboarding tour' });
        await expect(tour).toBeVisible();
        await expect(tour.getByText('Step 1 of 10')).toBeVisible();
        await expect(tour.getByRole('heading', { name: 'Transport' })).toBeVisible();
        await expect(tour.getByText('Tracks with recorded or imported material play back from here.')).toBeVisible();
        await expect(tour.getByText(/pre-wired|hear what you've got/i)).toHaveCount(0);
        await expect(tour.getByRole('button', { name: 'Back' })).toBeDisabled();
    });

    test('Advancing the tour moves to the next step and back again', async ({ page }) => {
        const tour = page.getByRole('dialog', { name: 'Onboarding tour' });
        await expect(tour.getByRole('heading', { name: 'Transport' })).toBeVisible();

        await tour.getByRole('button', { name: 'Next' }).click();

        await expect(tour.getByRole('heading', { name: 'Track list' })).toBeVisible();
        await expect(tour.getByText('Step 2 of 10')).toBeVisible();
        await expect(tour.getByRole('button', { name: 'Back' })).toBeEnabled();

        await tour.getByRole('button', { name: 'Back' }).click();

        await expect(tour.getByRole('heading', { name: 'Transport' })).toBeVisible();
        await expect(tour.getByText('Step 1 of 10')).toBeVisible();
    });

    test('skipping the tour remains completed after a new document', async ({ page }) => {
        const tour = page.getByRole('dialog', { name: 'Onboarding tour' });
        await expect(tour).toBeVisible();
        await tour.getByRole('button', { name: 'Skip tour' }).click();
        await expect(tour).toHaveCount(0);
        expect(await page.evaluate(() => localStorage.getItem('wd:onboarding-completed'))).toBe('1');

        await page.reload({ waitUntil: 'domcontentloaded' });
        await launch_new_project(page);
        await expect(page.getByText('Add your first track')).toBeVisible();
        const state = await page.evaluate(async (entryPath) => {
            const { arrangement, project }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            return {
                initialized: project.projectStore.value?.initialized,
                kinds: arrangement.trackStore.value?.tracks.map((track) => track.kind),
            };
        }, HYDRATION_ENTRY);
        expect(state.initialized).toBe(true);
        expect(state.kinds).toContain('master');
        expect(await page.evaluate(() => localStorage.getItem('wd:onboarding-completed'))).toBe('1');
        await expect(tour).toHaveCount(0);
        await page.getByRole('button', { name: 'MIDI Keys & synths' }).click();
        await expect(
            page
                .getByRole('grid', { name: /Track list/i })
                .getByRole('row')
                .first()
        ).toBeVisible();
        await expect(tour).toHaveCount(0);
    });
});
