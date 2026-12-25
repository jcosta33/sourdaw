import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

test.describe('Fermenter oscillator waveform', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('shows the selected layer and model when navigating between tasks', async ({ page }) => {
        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        // The layer being edited is the pressed key at the head of the Oscillator tab, and one in use.
        const expectEdited = async (number: number): Promise<void> => {
            const key = dialog
                .getByRole('group', { name: 'Layer', exact: true })
                .getByRole('button', { name: `Layer ${number}`, exact: true });
            await expect(key).toBeVisible();
            await expect(key).toHaveAttribute('aria-pressed', 'true');
            await expect(key).not.toHaveAttribute('aria-disabled');
        };
        await expectEdited(1);
        await expect(dialog.getByText('Patch waveform model')).toBeVisible();
        await dialog.getByRole('tab', { name: 'Layers', exact: true }).click();
        await dialog.getByRole('button', { name: 'Increase layer count' }).click();
        const layer2 = dialog.getByRole('button', { name: /^Layer 2/u });
        await layer2.click();
        await expect(layer2).toHaveAttribute('aria-pressed', 'true');
        await expect(layer2).toContainText('Patch engine: Wavetable');
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();
        await expectEdited(2);
        await expect(dialog.getByText('Patch settings may differ from individual layers')).toBeVisible();
        const engine = dialog.getByRole('group', { name: 'Oscillator engine' });
        const waveform = dialog.getByRole('group', { name: 'Oscillator waveform' });
        await engine.getByRole('button', { name: 'Analog', exact: true }).click();
        await expect(engine.getByRole('button', { name: 'Analog', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await waveform.getByRole('button', { name: 'Square', exact: true }).click();
        await expect(waveform.getByRole('button', { name: 'Square', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await expect(dialog.getByRole('img', { name: 'square oscillator waveform' })).toBeVisible();
        await expect(dialog.getByText('Patch waveform model · pulse width not shown')).toBeVisible();
        const pulseWidth = dialog.getByRole('slider', { name: 'Pulse width', exact: true });
        await expect(pulseWidth).toBeVisible();
        await expect(pulseWidth).toHaveAttribute('aria-valuenow', '0.5');
        await dialog.getByRole('tab', { name: 'Layers', exact: true }).click();
        await dialog.getByRole('button', { name: /^Layer 1/u }).click();
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();
        await expectEdited(1);
        await expect(dialog.getByText('Patch settings may differ from individual layers')).toBeVisible();
        await dialog.getByRole('tab', { name: 'Layers', exact: true }).click();
        await dialog.getByRole('button', { name: 'Decrease layer count' }).click();
        await expect(dialog.getByRole('button', { name: /^Layer 2/u })).toHaveCount(0);
        await dialog.getByRole('button', { name: /^Layer 1/u }).click();
        await expect(dialog.getByRole('button', { name: /^Layer 1/u })).toHaveAttribute('aria-pressed', 'true');
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();
        await expectEdited(1);
        await dialog
            .getByRole('group', { name: 'Oscillator engine' })
            .getByRole('button', { name: 'FM', exact: true })
            .click();
        await expect(
            dialog.getByText('Stored patch waveform setting · model available for Wavetable and Analog')
        ).toBeVisible();
    });

    test('Sine latches and releases default Saw', async ({ page }) => {
        const waveformRow = page
            .locator('.fermenter-faceplate')
            .getByRole('button', { name: 'Triangle', exact: true })
            .locator('xpath=..');
        const saw = waveformRow.getByRole('button', { name: 'Saw', exact: true });
        const sine = waveformRow.getByRole('button', { name: 'Sine', exact: true });

        await expect(saw).toHaveAttribute('aria-pressed', 'true');
        await expect(sine).not.toHaveAttribute('aria-pressed', 'true');

        await sine.dispatchEvent('click');

        await expect(sine).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByRole('img', { name: 'sine oscillator waveform' })).toBeVisible();
        await expect(saw).not.toHaveAttribute('aria-pressed', 'true');
    });
});
