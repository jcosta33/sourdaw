import { expect, test } from './e2eTest';
import { launch_from_template, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

// Status bar metrics depth. Existing spec asserts "text matches /CPU|Latency/i"
// — existence-only. This asserts the metric readouts render live-formatted
// values (Rate becomes a real kHz readout, Latency a real ms value) after the
// audio engine initializes on the EDM template.
test.describe('Status bar metrics — live readout formats', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });
        await wait_for_workspace_ready(page);
    });

    test('Rate readout shows a real sample-rate value after boot', async ({ page }) => {
        const status = page.getByRole('contentinfo', { name: 'Application status' });
        await expect(status).toBeVisible({ timeout: 5000 });

        // The rate starts as a dash; after the audio context initializes it
        // becomes a real value like "44.1 kHz" or "48 kHz".
        const rateValue = status.getByTestId('status-sample-rate');
        await expect.poll(async () => rateValue.innerText(), { timeout: 15_000 }).toMatch(/^[1-9]\d*(\.\d+)? kHz$/);
    });

    test('Latency readout shows a real ms value after boot', async ({ page }) => {
        const status = page.getByRole('contentinfo', { name: 'Application status' });
        await expect(status).toBeVisible({ timeout: 5000 });

        // Same contract: the dash placeholder is replaced by a live value.
        const latencyValue = status.getByTestId('status-latency');
        await expect.poll(async () => latencyValue.innerText(), { timeout: 15_000 }).toMatch(/^\d+\.\d ms$/);
        await expect.poll(async () => latencyValue.innerText()).not.toBe('0.0 ms');
    });
});
