import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DEFAULT_PATCH, type GlutenPatch, type GlutenTopology } from '../../../models/GlutenPatch';
import { GLUTEN_TOPOLOGY_GAPS } from '../../../models/GlutenTopologyGating';
import { type GlutenState } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenPanel } from '../GlutenPanel';

/**
 * The panel must not offer a control the topology it is running cannot hear.
 *
 * `GlutenEngine::set_param` forwards every name it does not handle itself to
 * all four topology structs at once, and each one drops what it has no arm for
 * through `_ => {}`. So a name reaching the engine says nothing about whether
 * the *active* topology heard it: on Diode, `release` and `auto_release` land
 * in `DiodeCompressor::set_param`'s catch-all, and the release coefficient is
 * recomputed from the Recovery position instead. The panel rendered a live
 * 25–5000 ms Release knob and a live Auto-rel chip directly above a caption
 * saying release times are fixed.
 *
 * `crates/daw-dsp/tests/gluten_topology_param_reach.rs` is the other half of
 * this: it renders the crate at two `release` values on each topology and
 * measures the output, so the census these gates read is a measurement rather
 * than a reading of the Rust.
 *
 */

// The shared setup stubs the tooltip out; the cases about reading a reason observe the real one.
vi.unmock('#/components/ui/tooltip');

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => {
        if (typeof defaultValue === 'object' && defaultValue !== null && 'tracks' in defaultValue) {
            return defaultValue;
        }
        return MOCKED_INSTANCES;
    }),
}));

vi.mock('../../../useCases/glutenParamBridge/setGlutenParamWithAudio', () => ({
    setGlutenParamWithAudio: vi.fn(),
}));

const setParam = vi.mocked(setGlutenParamWithAudio);

const DEVICE_ID = 'gluten-gating-device';

let MOCKED_INSTANCES: Record<string, GlutenState> = {};

function renderPanel(patch: Partial<GlutenPatch>) {
    MOCKED_INSTANCES = {
        [DEVICE_ID]: { patch: { ...DEFAULT_PATCH, ...patch }, uiLevel: 1 },
    };
    return render(<GlutenPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
}

function openSection(name: string): void {
    const sections = within(screen.getByRole('tablist', { name: 'Gluten editor sections' }));
    fireEvent.click(sections.getByRole('tab', { name }));
    expect(screen.getByRole('tabpanel', { name })).toBeVisible();
}

function knobFor(label: string): HTMLElement {
    return screen.getByRole('slider', { name: label });
}

/** The chip button whose visible text is `label`. */
function chipFor(label: string): HTMLElement {
    return screen.getByRole('button', { name: label });
}

describe('Gluten topology control gating', () => {
    beforeEach(() => {
        setParam.mockClear();
    });

    describe('the refusal is behaviour, not decoration', () => {
        // `aria-disabled` announces a state; it does not stop a click. The chip
        // has to refuse the write itself, or a greyed Auto release would still
        // toggle project truth and record automation for a parameter the
        // engine drops.
        it('does not write when a refused chip is clicked', () => {
            renderPanel({ topology: 'diode' });

            fireEvent.click(chipFor('Auto release'));

            expect(setParam).not.toHaveBeenCalled();
        });

        it('writes when the same chip is live', () => {
            renderPanel({ topology: 'vca' });

            fireEvent.click(chipFor('Auto release'));

            // The default patch has Auto release on, so the click turns it off.
            expect(setParam).toHaveBeenCalledWith('gluten-gating-device', 'autoRelease', false);
        });

        it('does not write when a refused OS chip is clicked', () => {
            renderPanel({ topology: 'vca' });

            openSection('Advanced');
            fireEvent.click(chipFor('4×'));

            expect(setParam).not.toHaveBeenCalled();
        });
    });

    describe('Diode', () => {
        it('shows the ratio and attack ranges the diode can actually hear', () => {
            renderPanel({ topology: 'diode', ratio: 20, attack: 0.02 });

            expect(knobFor('Ratio')).toHaveAttribute('aria-valuemin', '1.5');
            expect(knobFor('Ratio')).toHaveAttribute('aria-valuemax', '6');
            expect(knobFor('Ratio')).toHaveAttribute('aria-valuenow', '6');
            expect(knobFor('Attack')).toHaveAttribute('aria-valuemin', '0.5');
            expect(knobFor('Attack')).toHaveAttribute('aria-valuemax', '30');
            expect(knobFor('Attack')).toHaveAttribute('aria-valuenow', '0.5');
            expect(screen.getByText('6.0:1')).toBeInTheDocument();
            expect(screen.getByText('500 µs')).toBeInTheDocument();
        });

        it('refuses the Release knob and says why on the control itself', () => {
            renderPanel({ topology: 'diode' });

            const release = knobFor('Release');
            expect(release.getAttribute('aria-disabled')).toBe('true');
            expect(release).toHaveAccessibleDescription(
                'Release comes from Recovery on Diode, in five fixed steps. Choose VCA or FET to use it.'
            );
            // A title as well would say the reason twice.
            expect(release).not.toHaveAttribute('title');
        });

        it('refuses the Auto release chip and says why on the control itself', () => {
            renderPanel({ topology: 'diode' });

            const autoRelease = chipFor('Auto release');
            expect(autoRelease.getAttribute('aria-disabled')).toBe('true');
            expect(autoRelease).toHaveAccessibleDescription(
                "Auto release has nothing to do, as Recovery sets Diode's release. Choose VCA to use it."
            );
            expect(autoRelease).not.toHaveAttribute('title');
        });

        it('leaves Attack live, because the diode bridge does read it', () => {
            renderPanel({ topology: 'diode' });

            const attack = knobFor('Attack');
            expect(attack.getAttribute('aria-disabled')).toBeNull();
            expect(attack.getAttribute('title')).toBeNull();
        });
    });

    describe('VCA', () => {
        it('leaves Release and Auto release live, because the VCA reads both', () => {
            renderPanel({ topology: 'vca' });

            expect(knobFor('Release').getAttribute('aria-disabled')).toBeNull();
            expect(chipFor('Auto release').getAttribute('aria-disabled')).toBeNull();
        });
    });

    describe('FET', () => {
        it('limits Attack to the FET detector range without narrowing VCA', () => {
            renderPanel({ topology: 'fet', attack: 250 });

            expect(knobFor('Attack')).toHaveAttribute('aria-valuemin', '0.02');
            expect(knobFor('Attack')).toHaveAttribute('aria-valuemax', '2');
            expect(knobFor('Attack')).toHaveAttribute('aria-valuenow', '2');
            expect(screen.getByText('2 ms')).toBeInTheDocument();

            cleanup();
            renderPanel({ topology: 'vca', attack: 250 });

            expect(knobFor('Attack')).toHaveAttribute('aria-valuemax', '250');
            expect(knobFor('Attack')).toHaveAttribute('aria-valuenow', '250');
        });

        it('changes only the topology, leaving broader saved values available when VCA returns', () => {
            renderPanel({ topology: 'vca', ratio: 20, attack: 250 });

            const topology = within(screen.getByRole('group', { name: 'Primary topology' }));
            fireEvent.click(topology.getByRole('button', { name: 'FET' }));

            expect(setParam).toHaveBeenCalledTimes(1);
            expect(setParam).toHaveBeenCalledWith('gluten-gating-device', 'topology', 'fet');
        });
    });
});

/**
 * Where every control that carries a census row is drawn, and how it is found.
 *
 * The census weld (`glutenTopologyGating.spec.ts`) proves the table matches the
 * Rust; the gate's unit tests prove the table becomes the right answer. Neither
 * proves the answer reaches the screen — a control whose `gate` prop was never
 * passed would satisfy both and stay fully interactive. So the sweep below
 * renders the real panel on all four topologies and reads the DOM.
 *
 * `oversampling` is three chips rather than one control; all three are asserted,
 * because gating two of them would be indistinguishable from gating none.
 */
const CONTROL_LOCATORS: Record<string, () => HTMLElement[]> = {
    ratio: () => [knobFor('Ratio')],
    knee: () => [knobFor('Knee')],
    attack: () => [knobFor('Attack')],
    release: () => [knobFor('Release')],
    range: () => [knobFor('Range')],
    autoRelease: () => [chipFor('Auto release')],
    oversampling: () => [chipFor('1×'), chipFor('2×'), chipFor('4×')],
    scHpfFreq: () => [knobFor('SC HPF')],
    scLpfFreq: () => [knobFor('SC LPF')],
    scEqFreq: () => [knobFor('SC EQ')],
    scEqGain: () => [knobFor('EQ Gain')],
    scEqQ: () => [knobFor('EQ Q')],
    scHpfEnabled: () => [chipFor('HPF')],
    scLpfEnabled: () => [chipFor('LPF')],
    scEqEnabled: () => [chipFor('SC EQ')],
    extSidechain: () => [chipFor('Ext SC')],
    thrust: () => [chipFor('Thrust off'), chipFor('Thrust med'), chipFor('Thrust loud')],
};

/** What each control a type refuses says. The reason is the control's description and tooltip. */
const REFUSAL_REASONS: Record<GlutenTopology, Partial<Record<string, string>>> = {
    vca: {
        oversampling: "Oversampling isn't built for VCA yet. Choose FET or Diode to use it.",
    },
    opto: {
        oversampling: 'Oversampling has no use on Opto, which has no saturation stage. Choose FET or Diode to use it.',
        ratio: 'Opto sets its own ratio, about 3:1 to 6:1, or up to 10:1 in Limit. Choose VCA, FET or Diode to set it yourself.',
        attack: "Attack is always about 10 ms on Opto and can't be changed. Choose VCA, FET or Diode to use it.",
        release: 'Release follows the signal on Opto, about 60 ms to 5 s. Choose VCA or FET to use it.',
        autoRelease:
            "Auto release has nothing to do, as Opto's release already follows the signal. Choose VCA to use it.",
        knee: 'Opto has no Knee setting, as its ratio rises with level. Choose VCA to use it.',
        range: "Range isn't built for Opto yet. Choose VCA to use it.",
    },
    fet: {
        knee: "Knee isn't built for FET yet. Choose VCA to use it.",
        range: "Range isn't built for FET yet. Choose VCA to use it.",
        autoRelease: "Auto release isn't built for FET yet. Choose VCA to use it.",
    },
    diode: {
        release: 'Release comes from Recovery on Diode, in five fixed steps. Choose VCA or FET to use it.',
        autoRelease: "Auto release has nothing to do, as Recovery sets Diode's release. Choose VCA to use it.",
        knee: "Knee isn't built for Diode yet. Choose VCA to use it.",
        range: "Range isn't built for Diode yet. Choose VCA to use it.",
    },
};

/**
 * A patch that has no *patch-state* gap active, so this sweep measures only the
 * topology census.
 *
 * `scEqGain` leaves 0 dB because a flat bell makes SC EQ and EQ Q inert for a
 * reason that has nothing to do with the topology, and `blendTopology` is moved
 * off Opto because it defaults there and would make Stage 2 inert the moment
 * this sweep reached the Opto row. Both of those are asserted on their own,
 * below.
 */
function patchWithNoOverrides(topology: GlutenTopology): Partial<GlutenPatch> {
    return {
        topology,
        scEqGain: 6,
        blendAmount: 0,
        blendTopology: topology === 'vca' ? 'opto' : 'vca',
    };
}

describe('every censused control is actually refused on the screen', () => {
    it('sweeps every topology, and can locate every control it censuses', () => {
        // Two vacuity guards for the sweep below, both of which it needs and
        // neither of which it can provide for itself.
        //
        // `it.each` over an empty population registers *zero* tests and reports
        // nothing missing — emptying `GLUTEN_TOPOLOGY_GAPS` took the suite from
        // 24 to 20 passed with no diagnostic. So the population is pinned.
        expect(GLUTEN_TOPOLOGY_GAPS.map((gap) => gap.topology).sort()).toEqual(['diode', 'fet', 'opto', 'vca']);

        // And the sweep only checks rows it has a locator for, so a census row
        // whose control is missing from `CONTROL_LOCATORS` is never checked to
        // reach the DOM at all — deleting a line from that map left 24 passed.
        // Every censused parameter must be locatable.
        const locatable = new Set(Object.keys(CONTROL_LOCATORS));
        const unlocatable = [
            ...new Set(GLUTEN_TOPOLOGY_GAPS.flatMap((gap) => gap.params.map((param) => String(param.paramKey)))),
        ]
            .filter((paramKey) => !locatable.has(paramKey))
            .sort();

        expect(unlocatable).toEqual([]);
    });

    it.each(GLUTEN_TOPOLOGY_GAPS)('$topology', (gap) => {
        renderPanel(patchWithNoOverrides(gap.topology));

        const censused = new Set(gap.params.map((param) => String(param.paramKey)));
        expect(censused.size, `${gap.topology} must have at least one row to sweep`).toBeGreaterThan(0);

        for (const [paramKey, locate] of Object.entries(CONTROL_LOCATORS)) {
            openSection(controlSection(paramKey));
            const expectedInert = censused.has(paramKey);
            for (const element of locate()) {
                expect(
                    element.getAttribute('aria-disabled'),
                    `${paramKey} on ${gap.topology} (${element.getAttribute('aria-label') ?? element.textContent})`
                ).toBe(expectedInert ? 'true' : null);

                if (!expectedInert) {
                    continue;
                }
                // The reason has to travel with the disabled state, on the
                // same node — a greyed control that cannot say why is the
                // half-fix `RotaryKnob`'s `disabled` pairing exists to
                // prevent.
                const sentence = REFUSAL_REASONS[gap.topology][paramKey];
                expect(sentence, `no sentence listed for ${paramKey} on ${gap.topology}`).toBeDefined();
                // A title as well would say the reason twice.
                expect(element).not.toHaveAttribute('title');
                expect(element).toHaveAccessibleDescription(sentence);
            }
        }
    });

    it.each(['vca', 'opto', 'fet', 'diode'] as const)('keeps every detector control live on %s', (topology) => {
        renderPanel({ topology, scEqGain: 6 });

        for (const paramKey of DETECTOR_CONTROLS) {
            openSection(controlSection(paramKey));
            for (const element of CONTROL_LOCATORS[paramKey]!()) {
                expect(element.getAttribute('aria-disabled'), `${paramKey} on ${topology}`).toBeNull();
            }
        }
    });
});

/** The twelve controls the shared detector chain draws. */
const DETECTOR_CONTROLS = [
    'scHpfFreq',
    'scLpfFreq',
    'scEqFreq',
    'scEqGain',
    'scEqQ',
    'scHpfEnabled',
    'scLpfEnabled',
    'scEqEnabled',
    'extSidechain',
    'thrust',
] as const;

function controlSection(param: string): string {
    if (param === 'oversampling') {
        return 'Advanced';
    }
    if (param === 'thrust') {
        return 'Detector';
    }
    if (DETECTOR_CONTROLS.some((control) => control === param)) {
        return 'Sidechain';
    }
    return 'Dynamics';
}

describe('a control switched off by another control says so too', () => {
    it('refuses Link under Dual mono', () => {
        renderPanel({ topology: 'diode', stereoMode: 'dual-mono', scEqGain: 6 });

        openSection('Routing');
        const link = knobFor('Link');
        expect(link.getAttribute('aria-disabled')).toBe('true');
        expect(link).toHaveAccessibleDescription(
            'Dual mono keeps the two sides apart, so Link does nothing. Choose Stereo, Mid or Side to use Link.'
        );
        expect(link).not.toHaveAttribute('title');
    });

    it('leaves Link live in an ordinary stereo mode', () => {
        renderPanel({ topology: 'diode', stereoMode: 'stereo', scEqGain: 6 });

        openSection('Routing');
        expect(knobFor('Link').getAttribute('aria-disabled')).toBeNull();
    });

    it('refuses Stage 2 on the Opto primary the defaults produce', () => {
        // `blendTopology` defaults to Opto, so a saved amount above 0 reaches this: the
        // engine skips the stage, and the panel says so instead of offering its amount.
        renderPanel({ topology: 'opto', scEqGain: 6, blendAmount: 0.5 });

        expect(screen.getByRole('combobox', { name: 'Then into' })).toHaveDisplayValue('Nothing');
        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();
        expect(
            screen.getByText('The second stage does nothing while both are Opto. Choose another type under Then into.')
        ).toBeVisible();
    });

    it('says nothing about a stage that is off', () => {
        renderPanel({ topology: 'opto', scEqGain: 6 });

        expect(screen.queryByText(/both are Opto/)).toBeNull();
    });

    it('refuses the SC EQ frequency and width while the bell is flat', () => {
        renderPanel({ topology: 'diode', scEqGain: 0, scEqEnabled: true });

        openSection('Sidechain');
        for (const label of ['SC EQ', 'EQ Q']) {
            const knob = knobFor(label);
            expect(knob.getAttribute('aria-disabled'), label).toBe('true');
            expect(knob, label).toHaveAccessibleDescription(
                `${label} has nothing to shape while EQ Gain is 0 dB. Set EQ Gain first.`
            );
            expect(knob, label).not.toHaveAttribute('title');
        }

        // EQ Gain itself stays live — it is the way back.
        expect(knobFor('EQ Gain').getAttribute('aria-disabled')).toBeNull();
    });
});

describe('the Character card follows the DSP, not the selector', () => {
    it('shows the Stage-two topology’s own controls, labelled', () => {
        // A diode in stage two reads `recovery` — its only release control —
        // and the card used to render only `patch.topology`, putting it off
        // screen with no way to reach it.
        renderPanel({ topology: 'vca', blendTopology: 'diode', blendAmount: 0.5 });

        openSection('Advanced');
        expect(chipFor('Recovery 3').getAttribute('aria-disabled')).toBeNull();
        expect(screen.getByText('Primary — VCA')).toBeTruthy();
        expect(screen.getByText('Stage two — Diode')).toBeTruthy();
    });

    it('keeps the Stage-two block mounted and refuses it while Stage 2 is at zero', () => {
        // Keyed on the *named* Stage-two topology, not on engagement. Keying it
        // on `blendAmount > 0.001` mounted and unmounted four controls and the
        // card's scroll height while the user was still dragging the Stage 2
        // knob across the threshold.
        renderPanel({ topology: 'vca', blendTopology: 'diode', blendAmount: 0 });

        openSection('Advanced');
        const recovery = chipFor('Recovery 3');
        expect(recovery.getAttribute('aria-disabled')).toBe('true');
        expect(recovery).toHaveAccessibleDescription(
            "Recovery is for the second stage's Diode, which is off. Choose Diode under Then into to use this."
        );
        expect(recovery).not.toHaveAttribute('title');
    });

    it('keeps the same Recovery controls mounted when Stage 2 crosses zero engagement', () => {
        const patch = { topology: 'vca', blendTopology: 'diode', blendAmount: 0.001 } as const;
        const { rerender } = renderPanel(patch);
        openSection('Advanced');
        const recovery = chipFor('Recovery 3');
        expect(recovery).toHaveAttribute('aria-disabled', 'true');

        MOCKED_INSTANCES = {
            [DEVICE_ID]: { patch: { ...DEFAULT_PATCH, ...patch, blendAmount: 0.002 }, uiLevel: 1 },
        };
        rerender(<GlutenPanel deviceId={DEVICE_ID} />);

        expect(chipFor('Recovery 3')).toBe(recovery);
        expect(recovery).not.toHaveAttribute('aria-disabled');
    });

    it('shows one unheaded block when Stage two names the primary', () => {
        // The only single-stage state, and the one `blendTopology` defaults
        // into when the primary is Opto.
        renderPanel({ topology: 'opto', blendTopology: 'opto' });

        openSection('Advanced');
        expect(chipFor('Compress')).toBeVisible();
        expect(screen.queryByText('Primary — Opto')).toBeNull();
        expect(screen.queryByText('Recovery 3')).toBeNull();
    });
});

describe('the second stage’s menu', () => {
    it('offers all four topologies, refuses the primary’s own and says why on the menu', () => {
        renderPanel({ topology: 'opto', blendTopology: 'opto' });

        const menu = screen.getByRole('combobox', { name: 'Then into' });
        for (const label of ['Nothing', 'VCA', 'FET', 'Diode']) {
            expect(within(menu).getByRole('option', { name: label }), label).toBeEnabled();
        }
        expect(within(menu).getByRole('option', { name: 'Opto' })).toBeDisabled();
        expect(menu).toHaveAccessibleDescription(
            'Opto is already the primary type. Choose another, or change the primary.'
        );
    });
});

describe('the curve says which stage it draws', () => {
    it('names the first type while a second stage runs', () => {
        renderPanel({ topology: 'vca', blendTopology: 'fet', blendAmount: 0.5 });

        const curve = screen.getByRole('img', {
            name: 'Gluten compressor transfer curve, showing VCA only, not the second stage',
        });
        expect(within(curve).getByText('Out, VCA')).toBeVisible();
    });

    it.each<[string, Partial<GlutenPatch>]>([
        ['the second stage is off', { topology: 'vca', blendTopology: 'fet', blendAmount: 0 }],
        ['both stages name one type', { topology: 'vca', blendTopology: 'vca', blendAmount: 0.5 }],
    ])('reads Out alone while %s', (_state, patch) => {
        renderPanel(patch);

        const curve = screen.getByRole('img', { name: 'Gluten compressor transfer curve' });
        expect(within(curve).getByText('Out')).toBeVisible();
        expect(within(curve).queryByText(/Out,/)).toBeNull();
    });
});

describe('a refused control’s reason is readable without a pointer', () => {
    /** The events a browser sends for a tap, in its order. */
    function tap(target: Element): void {
        const finger = { pointerType: 'touch', pointerId: 1 };
        fireEvent.pointerDown(target, finger);
        fireEvent.pointerUp(target, finger);
        fireEvent.pointerLeave(target, finger);
        fireEvent.mouseDown(target);
        fireEvent.focus(target);
        fireEvent.mouseUp(target);
        fireEvent.click(target);
    }

    // The controls a Diode refuses in the overview, which a sighted player has no pointer to hover.
    const REFUSED_ON_DIODE = [
        ['Release', () => knobFor('Release'), REFUSAL_REASONS.diode.release],
        ['Auto release', () => chipFor('Auto release'), REFUSAL_REASONS.diode.autoRelease],
        ['Range', () => knobFor('Range'), REFUSAL_REASONS.diode.range],
        ['Knee', () => knobFor('Knee'), REFUSAL_REASONS.diode.knee],
    ] as const;

    it.each(REFUSED_ON_DIODE)(
        'shows why %s is refused when the keyboard reaches it',
        async (_name, locate, sentence) => {
            renderPanel({ topology: 'diode', scEqGain: 6, blendTopology: 'vca' });
            expect(screen.queryByRole('tooltip')).toBeNull();

            fireEvent.focus(locate());

            expect(sentence).toBeDefined();
            expect((await screen.findByRole('tooltip')).textContent).toBe(sentence);
        }
    );

    it.each(REFUSED_ON_DIODE)('shows why %s is refused when a finger taps it', async (_name, locate, sentence) => {
        renderPanel({ topology: 'diode', scEqGain: 6, blendTopology: 'vca' });
        expect(screen.queryByRole('tooltip')).toBeNull();

        tap(locate());

        expect(sentence).toBeDefined();
        expect((await screen.findByRole('tooltip')).textContent).toBe(sentence);
    });

    it.each([
        ['Release', () => knobFor('Release')],
        ['Auto release', () => chipFor('Auto release')],
        ['Range', () => knobFor('Range')],
        ['Knee', () => knobFor('Knee')],
    ])('shows no reason for a live %s by keyboard or by touch', (_name, locate) => {
        renderPanel({ topology: 'vca', scEqGain: 6, blendTopology: 'opto' });

        fireEvent.focus(locate());
        expect(screen.queryByRole('tooltip')).toBeNull();

        tap(locate());
        expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('reads Auto on the Ratio knob Opto ignores, with the reason on the knob', () => {
        renderPanel({ topology: 'opto', ratio: 8, scEqGain: 6, blendTopology: 'vca' });

        const ratio = knobFor('Ratio');
        expect(ratio).toHaveAttribute('aria-valuetext', 'Auto');
        expect(ratio).toHaveAttribute('aria-disabled', 'true');
        expect(ratio).toHaveAccessibleDescription(
            'Opto sets its own ratio, about 3:1 to 6:1, or up to 10:1 in Limit. Choose VCA, FET or Diode to set it yourself.'
        );
        expect(screen.queryByText('8.0:1')).toBeNull();
    });

    it('reads the number on the Ratio knob once a second stage hears it', () => {
        renderPanel({ topology: 'opto', ratio: 8, blendTopology: 'vca', blendAmount: 0.5 });

        expect(knobFor('Ratio')).toHaveAttribute('aria-valuetext', '8.0:1');
        expect(knobFor('Ratio')).not.toHaveAttribute('aria-disabled');
    });

    it('shows no refusal in the fully live primary card', () => {
        renderPanel({ topology: 'vca', scEqGain: 6, blendTopology: 'opto' });

        const primary = within(screen.getByRole('region', { name: 'Compressor controls' }));
        const knee = within(screen.getByRole('region', { name: 'Curve' })).getByRole('slider', { name: 'Knee' });
        expect(knee).not.toHaveAttribute('aria-disabled');
        expect(knee).not.toHaveAttribute('aria-describedby');
        for (const control of [...primary.getAllByRole('slider'), ...primary.getAllByRole('button')]) {
            const name = control.getAttribute('aria-label') ?? control.textContent ?? '';
            expect(control, name).not.toHaveAttribute('aria-disabled');
            expect(control, name).not.toHaveAttribute('aria-describedby');
        }
    });
});
