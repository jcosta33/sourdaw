import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenPanel } from '../GlutenPanel';

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store, defaultValue) => defaultValue),
}));
vi.mock('../../../useCases/glutenParamBridge/setGlutenParamWithAudio', () => ({
    setGlutenParamWithAudio: vi.fn(),
}));

// deviceId is a required prop on GlutenPanel — render with a real one.
const DEVICE_ID = 'gluten-test-device';

describe('GlutenPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        glutenStore.set({});
    });

    it('opens on Dynamics with the complete editor navigation', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const sections = within(screen.getByRole('tablist', { name: 'Gluten editor sections' }));
        expect(sections.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
            'Dynamics',
            'Detector',
            'Sidechain',
            'Routing',
            'Advanced',
        ]);
        expect(sections.getByRole('tab', { name: 'Dynamics' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('slider', { name: 'Attack' })).toBeVisible();
    });

    it('points the chosen tab at the panel it names', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const routing = screen.getByRole('tab', { name: 'Routing' });

        fireEvent.click(routing);

        const panel = screen.getByRole('tabpanel', { name: 'Routing' });
        expect(routing).toHaveAttribute('aria-controls', panel.id);
        expect(within(panel).getByRole('slider', { name: 'Link' })).toBeVisible();
    });

    it('reveals the selected task again when it has been scrolled out of view', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        const sidechain = screen.getByRole('tab', { name: 'Sidechain' });
        fireEvent.click(sidechain);
        // The panel holds the overview too, so the section inside it is what has to come into view.
        const task = screen.getByRole('tabpanel', { name: 'Sidechain' }).lastElementChild;
        if (!task) {
            throw new Error('Expected the Sidechain section');
        }
        workspace.scrollTop = 30;
        vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 200));
        vi.spyOn(task, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 350, 300, 400));

        fireEvent.click(sidechain);

        expect(sidechain).toHaveAttribute('aria-selected', 'true');
        expect(workspace.scrollTop).toBe(280);
    });

    it('reveals a newly chosen section once it has rendered', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        const panel = screen.getByRole('tabpanel', { name: 'Dynamics' });
        workspace.scrollTop = 30;
        // The section is the panel's last child once a tab other than Dynamics is chosen. Where it sits depends on
        // what it is showing.
        const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            if (this === workspace) {
                return new DOMRect(0, 100, 300, 200);
            }
            const isSection = this === panel.lastElementChild && this.textContent?.includes('Stereo routing');
            return new DOMRect(0, isSection ? 350 : 100, 300, 400);
        });

        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));

        expect(workspace.scrollTop).toBe(280);
        rects.mockRestore();
    });

    it('should expose the supported oversampling factors and not the invalid factor 3', () => {
        // Fix 3 — the OS control is now a discrete toggle over {1×, 2×, 4×}; the
        // step-1 knob that could select 3 is gone.
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Advanced' }));
        expect(screen.getByRole('button', { name: '1×' })).toBeVisible();
        expect(screen.getByRole('button', { name: '2×' })).toBeVisible();
        expect(screen.getByRole('button', { name: '4×' })).toBeVisible();
        expect(screen.queryByRole('button', { name: '3×' })).toBeNull();
    });

    it('should give the GR meter a per-instance accessible label derived from the patch name', () => {
        // The panel labels its meter from the patch, so two open Gluten panels' meters
        // are distinguishable. The default patch is named 'Init'.
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const meter = screen.getByLabelText('Init gain reduction meter');
        expect(meter.getAttribute('role')).toBe('meter');
    });

    it('keeps threshold keyboard-operable inside the named workspace', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const region = screen.getByRole('region', { name: 'Gluten workspace' });
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        expect(region).toContainElement(threshold);
        const value = Number(threshold.getAttribute('aria-valuenow'));
        fireEvent.keyDown(threshold, { key: 'ArrowUp' });
        expect(setGlutenParamWithAudio).toHaveBeenCalledWith(DEVICE_ID, 'threshold', value + 0.5, false);
    });

    // A device window's content stands on one shared edge, set by the element directly inside what scrolls.
    it('leaves the side padding to the element directly inside the workspace', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        const [content, readings] = workspace.children;

        expect(workspace.className).not.toMatch(/(^|\s)(p|px|pl|pr)-/);
        // The readings draw a line across the whole window, so their padding sits one element further in.
        expect(workspace.childElementCount).toBe(2);
        expect(readings).toBe(screen.getByRole('group', { name: 'Meter readings' }));
        expect(readings?.className).not.toMatch(/(^|\s)(p|px|pl|pr)-/);
        expect(readings?.lastElementChild).toHaveClass('device-window-content');
        expect(content).toHaveClass('device-window-content');
        expect(content?.className).not.toMatch(/(^|\s)(p|px|pl|pr)-/);
        expect(content).toContainElement(screen.getByRole('tabpanel', { name: 'Dynamics' }));
    });

    it('puts Threshold, Ratio and Knee under the curve, in that order', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const curve = within(screen.getByRole('region', { name: 'Curve' }));

        expect(curve.getByRole('img', { name: 'Gluten compressor transfer curve' })).toBeVisible();
        expect(curve.getAllByRole('slider').map((knob) => knob.getAttribute('aria-label'))).toEqual([
            'Threshold',
            'Ratio',
            'Knee',
        ]);
    });

    // jsdom lays nothing out, so this holds the container classes that place the knobs.
    it('stands the knobs beside the screen between one column and two, from the same tree', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const column = screen.getByRole('region', { name: 'Curve' });
        const screenBox = within(column).getByRole('img', { name: 'Gluten compressor transfer curve' }).parentElement;
        const knobs = column.lastElementChild;

        expect(column.firstElementChild).toBe(screenBox);
        expect(column.childElementCount).toBe(2);
        expect(column).toHaveClass(
            'grid',
            'grid-cols-1',
            '@[34.5rem]:grid-cols-[minmax(0,448px)_minmax(max-content,1fr)]',
            '@[34.5rem]:max-w-none',
            '@[46rem]:grid-cols-1',
            '@[46rem]:w-[362px]'
        );
        expect(knobs).toHaveClass(
            'grid-cols-3',
            '@[34.5rem]:grid-cols-1',
            '@[34.5rem]:content-between',
            '@[34.5rem]:px-6',
            '@[46rem]:grid-cols-3',
            '@[46rem]:content-normal',
            '@[46rem]:px-0'
        );
        expect(
            within(column)
                .getAllByRole('slider')
                .map((knob) => knobs?.contains(knob))
        ).toEqual([true, true, true]);
    });

    it.each([
        ['under 34.5rem', ['w-full', 'max-w-[448px]', 'grid-cols-1']],
        [
            'from 34.5rem to 46rem',
            [
                '@[34.5rem]:max-w-none',
                '@[34.5rem]:grid-cols-[minmax(0,448px)_minmax(max-content,1fr)]',
                '@[34.5rem]:gap-0',
            ],
        ],
        ['from 46rem', ['@[46rem]:w-[362px]', '@[46rem]:max-w-[362px]', '@[46rem]:grid-cols-1', '@[46rem]:gap-[33px]']],
    ])('sizes the square screen for a panel %s', (_range, classes) => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const column = screen.getByRole('region', { name: 'Curve' });

        expect(column).toHaveClass(...classes);
        expect(column.firstElementChild).toHaveClass('aspect-square', 'w-full');
    });

    it('reads the knee as a width without a sign, and the threshold as a level', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        expect(screen.getByRole('slider', { name: 'Knee' })).toHaveAttribute('aria-valuetext', '6.0 dB');
        expect(screen.getByRole('slider', { name: 'Threshold' })).toHaveAttribute('aria-valuetext', '−18.0 dB');
    });

    it.each([
        ['Threshold', 'threshold', 0.5],
        ['Ratio', 'ratio', 0.5],
        ['Knee', 'knee', 0.5],
    ])('writes one keyboard step of %s', (name, param, step) => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const knob = screen.getByRole('slider', { name });
        const value = Number(knob.getAttribute('aria-valuenow'));

        fireEvent.keyDown(knob, { key: 'ArrowUp' });

        expect(setGlutenParamWithAudio).toHaveBeenCalledWith(DEVICE_ID, param, value + step, false);
    });

    it.each([
        ['VCA', 'Clean glue and disciplined pull.'],
        ['Opto', 'Slow glow and easy leveling.'],
        ['FET', 'Fast grab with extra bark.'],
        ['Diode', 'Dense, thick, and a little stern.'],
    ])('describes the %s card in words that are on the card', (name, description) => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const card = within(screen.getByRole('group', { name: 'Primary topology' })).getByRole('button', { name });

        expect(card).toHaveAccessibleDescription(description);
        expect(within(card).getByText(description)).toBeVisible();
    });

    it('offers the four styles as one group of keys, with the current one pressed', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const styles = within(screen.getByRole('group', { name: 'Compressor style' })).getAllByRole('button');

        expect(styles.map((key) => [key.textContent, key.getAttribute('aria-pressed')])).toEqual([
            ['Glue', 'true'],
            ['Punch', 'false'],
            ['Smooth', 'false'],
            ['Pump', 'false'],
        ]);
    });

    it('exposes primary topology as a named group of controls with the current selection', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const topology = within(screen.getByRole('group', { name: 'Primary topology' }));
        expect(topology.getByRole('button', { name: 'VCA' })).toHaveAttribute('aria-pressed', 'true');
        for (const name of ['FET', 'Opto', 'Diode']) {
            expect(topology.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
        }
    });
});
