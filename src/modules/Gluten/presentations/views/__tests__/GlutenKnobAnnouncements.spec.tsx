import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    addGlutenDevice,
    closeGlutenProject,
    openGlutenProject,
    savedGlutenValue,
} from '../../../__tests__/glutenPanelProject';
import { GlutenPanel } from '../GlutenPanel';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
}));

beforeEach(async () => {
    await openGlutenProject();
});

afterEach(() => {
    cleanup();
    closeGlutenProject();
});

/** The engine's number for FET, whose knobs no other type has. */
const FET = 2;

describe('a fine key step', () => {
    it.each([
        ['Threshold', 'threshold', -18],
        ['Ratio', 'ratio', 4],
        ['Knee', 'knee', 6],
        ['Attack', 'attack', 10],
        ['Release', 'release', 300],
        ['Amount', 'amount', 50],
        ['Range', 'range', 15],
        ['Makeup', 'makeup', 3],
        ['Mix', 'mix', 0.5],
        ['SC HPF', 'scHpfFreq', 120],
        ['SC LPF', 'scLpfFreq', 8000],
        ['SC EQ', 'scEqFreq', 500],
        ['EQ Gain', 'scEqGain', 3],
        ['EQ Q', 'scEqQ', 2],
        ['Link', 'stereoLink', 0.5, 'Routing'],
        ['Look', 'lookahead', 5, 'Advanced'],
        ['Color', 'vcaCharacter', 0.008, 'Advanced'],
        ['Input', 'inputGain', 3, 'Advanced', FET],
        ['Output', 'outputGain', 2, 'Advanced', FET],
        ['Xfmr', 'xfmrDrive', 1, 'Advanced', FET],
        ['Odd', 'jfetK3', 0.2, 'Advanced', FET],
        ['Even', 'xfmrK2', 0.1, 'Advanced', FET],
    ])('is heard twice running on %s', async (name, param, from, tab = 'Sidechain', topology = undefined) => {
        // The bell is raised, so that its frequency and width are live.
        const parameterValues: Record<string, number> = { scEqGain: 3, [param]: from };
        if (topology !== undefined) {
            parameterValues.topology = topology;
        }
        addGlutenDevice(parameterValues);
        render(<GlutenPanel deviceId="a" />);
        fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: tab }));
        const knob = screen.getByRole('slider', { name });
        const read = () => ({
            value: Number(knob.getAttribute('aria-valuenow')),
            text: knob.getAttribute('aria-valuetext'),
            printed: knob.parentElement?.lastElementChild?.textContent,
        });

        const before = read();
        fireEvent.keyDown(knob, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(knob, { key: 'ArrowUp', shiftKey: true });
        const first = read();
        fireEvent.keyDown(knob, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(knob, { key: 'ArrowUp', shiftKey: true });
        const second = read();

        expect(first.value).toBeGreaterThan(before.value);
        expect(second.value).toBeGreaterThan(first.value);
        expect(before.printed).toBe(before.text);
        expect(first.printed).toBe(first.text);
        expect(second.printed).toBe(second.text);
        expect(first.text).not.toBe(before.text);
        expect(second.text).not.toBe(first.text);
        // Let both writes finish before the project closes.
        await waitFor(() => expect(savedGlutenValue(param)).toBe(second.value));
    });
});
