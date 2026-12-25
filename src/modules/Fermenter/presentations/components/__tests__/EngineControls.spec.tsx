/**
 * The five engines' own controls, through the row that draws them: which group each brings, what each knob
 * sets, over which range, and what it prints and says.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FERMENTER_PARAMS } from '../../../models/FermenterParams';
import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { MacroReachContext } from '../MacroReachContext';
import { SourceRow } from '../SourceRow';

type OnParam = Parameters<typeof SourceRow>[0]['onParam'];

/** A macro's reach over the middle half of the parameter's range: an arc is drawn only inside the range. */
function reachWithinRange(paramId: string): { from: number; to: number } {
    const param = FERMENTER_PARAMS.find((entry) => entry.id === paramId);
    if (!param) {
        throw new Error(`No Fermenter parameter "${paramId}"`);
    }
    const quarter = (param.max - param.min) / 4;
    return { from: param.min + quarter, to: param.max - quarter };
}

function renderRow(overrides: Partial<FermenterPatch>, reached: readonly string[] = []) {
    const onParam = vi.fn<OnParam>();
    const reach = new Map(reached.map((paramId) => [paramId, reachWithinRange(paramId)]));
    render(
        <MacroReachContext value={reach}>
            <SourceRow patch={{ ...DEFAULT_PATCH, ...overrides }} onParam={onParam} />
        </MacroReachContext>
    );
    return onParam;
}

const knob = (name: string) => screen.getByRole('slider', { name });
const group = (name: string) => screen.getByRole('group', { name });
const knobNames = (name: string) =>
    within(group(name))
        .getAllByRole('slider')
        .map((slider) => slider.getAttribute('aria-label'));

const GROUPS = [
    [2, 'Modulation', ['FM feedback', 'FM depth']],
    [3, 'String', ['String damping', 'String brightness']],
    [
        4,
        'Grains',
        [
            'Granular density',
            'Granular size',
            'Granular position',
            'Granular spray',
            'Granular pitch variation',
            'Granular pan spread',
        ],
    ],
    [5, 'Partials', ['Additive partials', 'Additive tilt', 'Additive odd emphasis', 'Additive inharmonicity']],
    [6, 'Sample', ['Sampler start', 'Sampler end']],
] as const;

/** Every knob: engine, name, parameter, range, step, default, a stored value and one arrow press above it. */
const KNOBS = [
    [2, 'FM feedback', 'fmFeedback', 0, 1, 0.01, 0, 0.3, 0.31],
    [2, 'FM depth', 'fmModAmount', 0, 4, 0.01, 1, 2, 2.01],
    [2, 'Operator 1 ratio', 'fmRatio1', 0.5, 16, 0.5, 1, 2.5, 3],
    [2, 'Operator 2 ratio', 'fmRatio2', 0.5, 16, 0.5, 2, 2.5, 3],
    [2, 'Operator 3 ratio', 'fmRatio3', 0.5, 16, 0.5, 3, 2.5, 3],
    [2, 'Operator 4 ratio', 'fmRatio4', 0.5, 16, 0.5, 4, 2.5, 3],
    [2, 'Operator 1 level', 'fmLevel1', 0, 1, 0.01, 1, 0.4, 0.41],
    [2, 'Operator 2 level', 'fmLevel2', 0, 1, 0.01, 0.8, 0.4, 0.41],
    [2, 'Operator 3 level', 'fmLevel3', 0, 1, 0.01, 0.5, 0.4, 0.41],
    [2, 'Operator 4 level', 'fmLevel4', 0, 1, 0.01, 0.3, 0.4, 0.41],
    [3, 'String damping', 'ksDamping', 0, 0.99, 0.01, 0.5, 0.4, 0.41],
    [3, 'String brightness', 'ksBrightness', 0.1, 1, 0.01, 0.7, 0.4, 0.41],
    [4, 'Granular density', 'grainDensity', 1, 100, 1, 20, 30, 31],
    [4, 'Granular size', 'grainSize', 5, 500, 1, 50, 100, 101],
    [4, 'Granular position', 'grainPosition', 0, 1, 0.01, 0, 0.4, 0.41],
    [4, 'Granular spray', 'grainSpray', 0, 1, 0.01, 0.1, 0.4, 0.41],
    [4, 'Granular pitch variation', 'grainPitchVar', 0, 12, 0.1, 0, 3, 3.1],
    [4, 'Granular pan spread', 'grainPanSpread', 0, 1, 0.01, 0.5, 0.2, 0.21],
    [5, 'Additive partials', 'additivePartials', 1, 64, 1, 32, 20, 21],
    [5, 'Additive tilt', 'additiveTilt', -6, 6, 0.1, 0, 1.5, 1.6],
    [5, 'Additive odd emphasis', 'additiveOdd', 0, 1, 0.01, 0, 0.4, 0.41],
    [5, 'Additive inharmonicity', 'additiveInharm', 0, 0.1, 0.001, 0, 0.02, 0.021],
    [6, 'Sampler start', 'samplerStart', 0, 1, 0.01, 0, 0.2, 0.21],
    [6, 'Sampler end', 'samplerEnd', 0, 1, 0.01, 1, 0.6, 0.61],
] as const;

/** The parameters a macro can target, among these. */
const TARGETABLE = KNOBS.filter(([, , paramId]) =>
    FERMENTER_PARAMS.some((param) => param.id === paramId && !param.step)
);

describe("the engines' own controls", () => {
    it.each(GROUPS)('gives engine %s the %s group between Source and Noise', (oscEngine, name, knobs) => {
        renderRow({ oscEngine });

        expect(group('Source').compareDocumentPosition(group(name))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(group(name).compareDocumentPosition(group('Noise'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(within(group(name)).getByRole('heading')).toHaveTextContent(name);
        expect(knobNames(name)).toEqual(knobs);
        expect(screen.queryByRole('group', { name: 'Unison' })).not.toBeInTheDocument();
    });

    it.each([0, 1])('keeps Unison on engine %s, with no engine group', (oscEngine) => {
        renderRow({ oscEngine });

        expect(knobNames('Unison')).toEqual(['Voices', 'Detune', 'Spread']);
        for (const [, name] of GROUPS) {
            expect(screen.queryByRole('group', { name })).not.toBeInTheDocument();
        }
    });

    it("draws FM's four operators after the row, each with a ratio and a level", () => {
        renderRow({ oscEngine: 2 });

        for (const operator of [1, 2, 3, 4]) {
            const name = `Operator ${operator}`;
            expect(knobNames(name)).toEqual([`${name} ratio`, `${name} level`]);
            expect(group('Noise').compareDocumentPosition(group(name))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        }
    });

    it.each(KNOBS)(
        'on engine %s routes %s to %s with its range, step and default',
        (oscEngine, name, paramId, min, max, step, fallback, stored, up) => {
            const onParam = renderRow({ oscEngine, [paramId]: stored });

            expect(knob(name)).toHaveAttribute('aria-valuemin', String(min));
            expect(knob(name)).toHaveAttribute('aria-valuemax', String(max));
            expect(knob(name)).toHaveAttribute('aria-valuenow', String(stored));

            fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
            expect(onParam).toHaveBeenLastCalledWith(paramId, expect.closeTo(up, 5));
            expect(up - stored).toBeCloseTo(step, 5);

            fireEvent.doubleClick(knob(name));
            expect(onParam).toHaveBeenLastCalledWith(paramId, fallback);
        }
    );

    it.each([
        [2, 'fmFeedback', 0.306, 'FM feedback', 'Feedback', '31%', '30.6%'],
        [2, 'fmModAmount', 1, 'FM depth', 'Depth', '1.00', '1'],
        [2, 'fmRatio2', 2, 'Operator 2 ratio', 'Ratio', '2.0×', '2×'],
        [2, 'fmLevel3', 0.5, 'Operator 3 level', 'Level', '50%', '50%'],
        [3, 'ksDamping', 0.426, 'String damping', 'Damping', '43%', '42.6%'],
        [3, 'ksBrightness', 0.85, 'String brightness', 'Brightness', '85%', '85%'],
        [4, 'grainDensity', 23.4, 'Granular density', 'Density', '23 /s', '23.4 /s'],
        [4, 'grainSize', 50, 'Granular size', 'Size', '50 ms', '50 ms'],
        [4, 'grainPosition', 0.25, 'Granular position', 'Position', '25%', '25%'],
        [4, 'grainSpray', 0.1, 'Granular spray', 'Spray', '10%', '10%'],
        [4, 'grainPitchVar', 2, 'Granular pitch variation', 'Pitch', '±2.0 st', '±2.0 st'],
        [4, 'grainPanSpread', 0.5, 'Granular pan spread', 'Spread', '50%', '50%'],
        [5, 'additivePartials', 48, 'Additive partials', 'Partials', '48', '48'],
        [5, 'additiveTilt', 1.5, 'Additive tilt', 'Tilt', '+1.5 dB', '+1.5 dB'],
        [5, 'additiveTilt', -3, 'Additive tilt', 'Tilt', '−3.0 dB', '−3.0 dB'],
        [5, 'additiveTilt', 0.02, 'Additive tilt', 'Tilt', '0.0 dB', '+0.02 dB'],
        [5, 'additiveOdd', 0.67, 'Additive odd emphasis', 'Odd', '67%', '67%'],
        [5, 'additiveInharm', 0.04, 'Additive inharmonicity', 'Inharm', '4.0%', '4%'],
        [6, 'samplerStart', 0.333, 'Sampler start', 'Start', '33%', '33.3%'],
        [6, 'samplerEnd', 1, 'Sampler end', 'End', '100%', '100%'],
    ] as const)('on engine %s prints %s of %s', (oscEngine, paramId, stored, name, printedName, printed, spoken) => {
        renderRow({ oscEngine, [paramId]: stored });
        const caption = knob(name).closest('[data-slot="device-knob"]');

        expect(caption).toHaveTextContent(`${printedName}${printed}`);
        expect(knob(name)).toHaveAttribute('aria-valuetext', spoken);
    });

    it.each([
        [3.655078125, 3],
        [0.5, 1],
        [99, 64],
    ])('shows a stored %s as %s partials and steps whole from it with Shift', (stored, shown) => {
        const onParam = renderRow({ oscEngine: 5, additivePartials: stored });

        expect(knob('Additive partials')).toHaveAttribute('aria-valuenow', String(shown));
        expect(onParam).not.toHaveBeenCalled();
        fireEvent.keyDown(knob('Additive partials'), { key: shown === 64 ? 'ArrowDown' : 'ArrowUp', shiftKey: true });
        expect(onParam).toHaveBeenLastCalledWith('additivePartials', shown === 64 ? 63 : shown + 1);
    });

    it('offers the three play modes, marks the chosen one and routes each to samplerMode', () => {
        const onParam = renderRow({ oscEngine: 6, samplerMode: 1 });
        const keys = within(group('Play mode'));

        expect(keys.getAllByRole('button').map((key) => key.textContent)).toEqual(['One-shot', 'Loop', 'Ping-pong']);
        expect(keys.getByRole('button', { name: 'Loop' })).toHaveAttribute('aria-pressed', 'true');
        expect(keys.getByRole('button', { name: 'One-shot' })).toHaveAttribute('aria-pressed', 'false');
        for (const [index, name] of ['One-shot', 'Loop', 'Ping-pong'].entries()) {
            fireEvent.click(keys.getByRole('button', { name }));
            expect(onParam).toHaveBeenLastCalledWith('samplerMode', index);
        }
    });

    it.each(TARGETABLE)("on engine %s draws the chosen macro's arc on %s", (oscEngine, name, paramId) => {
        renderRow({ oscEngine }, [paramId]);

        expect(knob(name).querySelector('[data-knob-reach]')).not.toBeNull();
    });

    it('draws no arc on an engine knob the chosen macro does not move', () => {
        renderRow({ oscEngine: 4 }, ['grainSize']);

        expect(knob('Granular density').querySelector('[data-knob-reach]')).toBeNull();
    });
});
