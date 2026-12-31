import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { CRUST_OVERSAMPLE_FACTORS, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import {
    crustStore,
    crustMeterStore,
    defaultCrustState,
    INITIAL_METERS,
    type CrustInstanceState,
    type CrustMeterState,
} from '../../../stores/crustStore';
import * as gestureUseCase from '../../../useCases/createCrustParameterGesture';
import { CrustPanel } from '../CrustPanel';

const useCaseMocks = vi.hoisted(() => ({
    resetCrustPanelMeters: vi.fn(),
    resetCrustTruePeakIndicator: vi.fn(),
    setCrustParamWithAudio: vi.fn(),
    hydrateCrustPatchFromProject: vi.fn(),
    useCrustMeters: vi.fn(),
    setCrustStreamingPreset: vi.fn(),
    getAudioSampleRate: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: useCaseMocks.getAudioSampleRate,
}));

vi.mock('../../../useCases/setCrustStreamingPreset', () => ({
    setCrustStreamingPreset: useCaseMocks.setCrustStreamingPreset,
}));

vi.mock('../../../useCases/crustParamBridge/setCrustParamWithAudio', () => ({
    setCrustParamWithAudio: useCaseMocks.setCrustParamWithAudio,
}));

vi.mock('../../../useCases/crustParamBridge/hydrateCrustPatchFromProject', () => ({
    hydrateCrustPatchFromProject: useCaseMocks.hydrateCrustPatchFromProject,
}));

vi.mock('../../../useCases/resetCrustPanelMeters', () => ({
    resetCrustPanelMeters: useCaseMocks.resetCrustPanelMeters,
}));

vi.mock('../../../useCases/resetCrustTruePeakIndicator', () => ({
    resetCrustTruePeakIndicator: useCaseMocks.resetCrustTruePeakIndicator,
}));

// The meters hook is the panel's only meter source, so each case hands it an
// exact reading. The patch arrives through the instances store below.
vi.mock('../../hooks/useCrustMeters', () => ({
    useCrustMeters: (deviceId: string) => (useCaseMocks.useCrustMeters as (id: string) => CrustMeterState)(deviceId),
}));

// useStore is mocked so each case can hand CrustPanel an exact instances map
// and observe what the view derives from it. Any other store (e.g. the track
// state the hydration effect reads) falls back to its supplied default so the
// subtree still renders.
let crustInstancesForTest: Record<string, CrustInstanceState> = {};
vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: unknown, defaultValue: unknown) => {
        if (store === crustStoreRef.current) {
            return crustInstancesForTest;
        }
        return defaultValue;
    },
}));

// crustStore identity is needed inside the mock factory, which is hoisted above
// the import; reference it lazily through a holder.
const crustStoreRef: { current: unknown } = { current: undefined };

// CrustWaveformDisplay is the public surface where the input/output meter floor
// reaches the renderer. Capture the props CrustPanel forwards to it.
const waveformProps = vi.fn();
vi.mock('../../components/CrustWaveformDisplay', () => ({
    CrustWaveformDisplay: (props: { inputDb: number; outputDb: number }) => {
        waveformProps(props);
        return null;
    },
}));

function lastWaveformProps(): { inputDb: number; outputDb: number } {
    const calls = waveformProps.mock.calls;
    return calls[calls.length - 1]?.[0] as { inputDb: number; outputDb: number };
}

function instanceWith(patchPartial: Partial<typeof DEFAULT_CRUST_PATCH>): CrustInstanceState {
    return { patch: { ...DEFAULT_CRUST_PATCH, ...patchPartial } };
}

/** Stands in for the panel's gesture, so a case sees what the panel starts and writes through it. */
function spyOnGesture() {
    const start = vi.fn(() => 1);
    const change = vi.fn(() => Promise.resolve());
    vi.spyOn(gestureUseCase, 'createCrustParameterGesture').mockReturnValueOnce({
        start,
        change,
        isCurrent: () => true,
        settle: () => Promise.resolve(),
        cancel: () => undefined,
        dispose: () => undefined,
    });
    return { start, change };
}

function chooseTarget(name: RegExp): void {
    fireEvent.keyDown(screen.getByRole('button', { name: /^Loudness target:/ }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name }));
}

describe('CrustPanel', () => {
    afterEach(() => vi.restoreAllMocks());
    beforeEach(() => {
        vi.clearAllMocks();
        crustStoreRef.current = crustStore;
        crustInstancesForTest = {};
        useCaseMocks.useCrustMeters.mockReturnValue(INITIAL_METERS);
        useCaseMocks.getAudioSampleRate.mockReturnValue(48_000);
        crustStore.set({});
        crustMeterStore.set({});
    });

    it('closes the target menu on the first Escape and returns focus before the host handles another', async () => {
        const name = 'Loudness target: Spotify / Apple Music, -14 LUFS';
        const outerEscape = vi.fn();
        render(
            <div onKeyDown={(event) => event.key === 'Escape' && outerEscape()}>
                <CrustPanel deviceId="crust-1" />
            </div>
        );
        const trigger = screen.getByRole('button', { name });
        act(() => trigger.focus());
        fireEvent.keyDown(trigger, { key: 'Enter' });
        const [option] = within(screen.getByRole('menu', { name })).getAllByRole('menuitemradio');
        act(() => option?.focus());
        expect(option).toHaveFocus();

        fireEvent.keyDown(screen.getByRole('menu', { name }), { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(outerEscape).not.toHaveBeenCalled();
        fireEvent.keyDown(trigger, { key: 'Escape' });
        expect(outerEscape).toHaveBeenCalledTimes(1);
    });

    it('keeps the focus inside the open target menu', () => {
        render(<CrustPanel deviceId="crust-1" />);
        const reset = screen.getByRole('button', { name: 'Reset' });
        fireEvent.keyDown(screen.getByRole('button', { name: /^Loudness target:/ }), { key: 'Enter' });
        const menu = screen.getByRole('menu');

        act(() => reset.focus());

        expect(menu.contains(document.activeElement)).toBe(true);
    });

    it('carries Tab round inside the open preset list, both ways', () => {
        render(<CrustPanel deviceId="crust-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        const list = within(screen.getByRole('dialog', { name: 'Crust presets' }));
        const search = list.getByRole('searchbox', { name: 'Search Crust presets' });
        const lastRow = list.getByRole('button', { name: 'Warm Analog' });

        act(() => lastRow.focus());
        fireEvent.keyDown(lastRow, { key: 'Tab' });

        expect(search).toHaveFocus();
        fireEvent.keyDown(search, { key: 'Tab', shiftKey: true });
        expect(lastRow).toHaveFocus();
    });

    it('writes the chosen target’s true peak to the ceiling once, after the target is accepted', async () => {
        const { start, change } = spyOnGesture();
        const accepted = Promise.withResolvers<boolean>();
        useCaseMocks.setCrustStreamingPreset.mockReturnValue(accepted.promise);
        render(<CrustPanel deviceId="crust-1" />);

        chooseTarget(/Amazon Music/);

        expect(useCaseMocks.setCrustStreamingPreset).toHaveBeenCalledExactlyOnceWith('crust-1', 'amazon');
        expect(start).not.toHaveBeenCalled();
        expect(change).not.toHaveBeenCalled();
        await act(async () => accepted.resolve(true));
        expect(start).toHaveBeenCalledExactlyOnceWith('ceiling');
        expect(change).toHaveBeenCalledExactlyOnceWith('ceiling', -2, false, true);
    });

    it('leaves the ceiling alone when the target is refused', async () => {
        const { change } = spyOnGesture();
        useCaseMocks.setCrustStreamingPreset.mockResolvedValue(false);
        render(<CrustPanel deviceId="crust-1" />);

        chooseTarget(/Amazon Music/);
        await act(async () => Promise.resolve());

        expect(useCaseMocks.setCrustStreamingPreset).toHaveBeenCalledExactlyOnceWith('crust-1', 'amazon');
        expect(change).not.toHaveBeenCalled();
    });

    it('lists loudness figures for every target but Custom, which sets neither', () => {
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.keyDown(screen.getByRole('button', { name: /^Loudness target:/ }), { key: 'Enter' });

        expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual([
            'Spotify / Apple Music-14 LUFS · TP -1.0',
            'YouTube-14 LUFS · TP -1.0',
            'Tidal-14 LUFS · TP -1.0',
            'Amazon Music-14 LUFS · TP -2.0',
            'EBU R128-23 LUFS · TP -1.0',
            'ATSC A/85 (US TV)-24 LUFS · TP -2.0',
            'CD Master-9 LUFS · TP -0.1',
            'Club / Dance-8 LUFS · TP -0.3',
            'Hi-Fi Streaming-12 LUFS · TP -1.0',
            'Custom…',
        ]);
    });

    it('leaves the ceiling alone for the Custom target', async () => {
        const { change } = spyOnGesture();
        useCaseMocks.setCrustStreamingPreset.mockResolvedValue(true);
        render(<CrustPanel deviceId="crust-1" />);

        chooseTarget(/Custom/);
        await act(async () => Promise.resolve());

        expect(useCaseMocks.setCrustStreamingPreset).toHaveBeenCalledExactlyOnceWith('crust-1', 'custom');
        expect(change).not.toHaveBeenCalled();
    });

    it('forwards the store meter floor (-100) for input/output verbatim', () => {
        useCaseMocks.useCrustMeters.mockReturnValue(defaultCrustState);

        render(<CrustPanel deviceId="crust-1" />);

        const props = lastWaveformProps();
        // INITIAL_METERS seeds inputDb/outputDb at -100; the panel must read it
        // straight from the store, not impose its own number.
        expect(props.inputDb).toBe(defaultCrustState.inputDb);
        expect(props.outputDb).toBe(defaultCrustState.outputDb);
        expect(props.inputDb).toBe(-100);
        expect(props.outputDb).toBe(-100);
    });

    it('passes the store meter values through without a -60 view fallback', () => {
        // The store is the single source of the meter floor. A value the view
        // never produces on its own must reach the renderer untouched.
        useCaseMocks.useCrustMeters.mockReturnValue({ ...INITIAL_METERS, inputDb: -73, outputDb: -84 });

        render(<CrustPanel deviceId="crust-1" />);

        const props = lastWaveformProps();
        expect(props.inputDb).toBe(-73);
        expect(props.outputDb).toBe(-84);
    });

    it('does not inject a -60 magic number when a meter field is absent', () => {
        // A nullish meter field is what distinguishes a faithful pass-through
        // from a magic-number fallback: the renderer must not receive a
        // fabricated default.
        useCaseMocks.useCrustMeters.mockReturnValue({
            ...INITIAL_METERS,
            inputDb: undefined as unknown as number,
            outputDb: undefined as unknown as number,
        });

        render(<CrustPanel deviceId="crust-1" />);

        const props = lastWaveformProps();
        expect(props.inputDb).not.toBe(-60);
        expect(props.outputDb).not.toBe(-60);
    });

    it('treats the custom preset as no fixed LUFS target (null), matching its skipped ceiling write', () => {
        // 'custom' labels itself "Custom" and skips the ceiling write, so the
        // derived target must be null — not the −14 its row carries. The
        // waveform's lufsTarget prop is the
        // observable seam: a non-null number here would draw a target line and
        // drive penalty math the label denies.
        crustInstancesForTest = { 'crust-1': instanceWith({ streamingPreset: 'custom' }) };

        render(<CrustPanel deviceId="crust-1" />);

        const props = lastWaveformProps() as unknown as { lufsTarget: number | null };
        expect(props.lufsTarget).toBeNull();
    });

    it('derives the fixed LUFS target for a non-custom preset', () => {
        crustInstancesForTest = { 'crust-1': instanceWith({ streamingPreset: 'ebu_r128' }) };

        render(<CrustPanel deviceId="crust-1" />);

        const props = lastWaveformProps() as unknown as { lufsTarget: number | null };
        expect(props.lufsTarget).toBe(-23);
    });

    it('renders its own device’s patch, never another instance’s (#3672)', () => {
        // Crust A pushed its ceiling to -1.5; B's own saved value is the
        // default -0.3. Opening B must read B's own patch.
        crustInstancesForTest = {
            'crust-a': instanceWith({ ceiling: -1.5 }),
            'crust-b': instanceWith({ ceiling: DEFAULT_CRUST_PATCH.ceiling }),
        };

        render(<CrustPanel deviceId="crust-b" />);

        expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toHaveValue(
            DEFAULT_CRUST_PATCH.ceiling
        );
        expect(screen.getAllByText('Ceiling')).toHaveLength(1);
        expect(screen.getByText('dBTP')).toBeInTheDocument();
    });

    it('renders its own device’s meters even after another instance ticked (#3672)', () => {
        useCaseMocks.useCrustMeters.mockImplementation((deviceId: string) =>
            deviceId === 'crust-a' ? { ...INITIAL_METERS, inputDb: -12 } : { ...INITIAL_METERS, inputDb: -30 }
        );
        crustInstancesForTest = {
            'crust-a': instanceWith({}),
            'crust-b': instanceWith({}),
        };

        render(<CrustPanel deviceId="crust-b" />);

        // B's panel forwards B's frame, not the -12 A emitted.
        expect(lastWaveformProps().inputDb).toBe(-30);
    });

    it('hydrates the visible patch from the project before first paint of the effect run', () => {
        // The hydration effect runs on mount with the panel's own device id.
        crustInstancesForTest = { 'crust-1': instanceWith({}) };
        render(<CrustPanel deviceId="crust-1" />);

        expect(useCaseMocks.hydrateCrustPatchFromProject).toHaveBeenCalledWith('crust-1');
    });

    it('opens in Limiter and keeps the selected section through patch and meter updates', () => {
        crustInstancesForTest = { 'crust-1': instanceWith({ uiLevel: 5 }) };
        const panel = render(<CrustPanel deviceId="crust-1" />);
        expect(screen.getByRole('tab', { name: 'Limiter' })).toHaveAttribute('aria-selected', 'true');
        const selector = screen.getByRole('combobox', { name: 'Crust section' });
        expect(selector).toHaveValue('Limiter');
        expect(screen.getByRole('switch', { name: 'Attack auto' })).toBeVisible();

        fireEvent.change(selector, { target: { value: 'Saturation' } });
        expect(screen.getByRole('switch', { name: 'Saturation' })).toBeVisible();
        expect(screen.queryByRole('switch', { name: 'Attack auto' })).toBeNull();

        crustInstancesForTest = { 'crust-1': instanceWith({ uiLevel: 1, name: 'Punchy Bus' }) };
        useCaseMocks.useCrustMeters.mockReturnValue({ ...INITIAL_METERS, lufsShortTerm: -7 });
        panel.rerender(<CrustPanel deviceId="crust-1" />);
        expect(selector).toHaveValue('Saturation');
        expect(screen.getByRole('switch', { name: 'Saturation' })).toBeVisible();
        expect(screen.getByRole('group', { name: 'Limiter algorithm' })).toBeVisible();
        expect(screen.getByRole('slider', { name: 'Input gain' })).toBeVisible();
        expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toBeVisible();
        expect(screen.getByRole('button', { name: 'True peak' })).toBeVisible();
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('keeps the Routing view through patch and meter updates', () => {
        const panel = render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));
        crustInstancesForTest = { 'crust-1': instanceWith({ style: 'loud', algorithm: 'wall', uiLevel: 1 }) };
        useCaseMocks.useCrustMeters.mockReturnValue({ ...INITIAL_METERS, lufsShortTerm: -9 });
        panel.rerender(<CrustPanel deviceId="crust-1" />);

        expect(screen.getByRole('tab', { name: 'Routing' })).toHaveAttribute('aria-selected', 'true');
        const view = within(screen.getByRole('tabpanel', { name: 'Routing' }));
        expect(view.getByRole('button', { name: 'Loud' })).toHaveAttribute('aria-pressed', 'true');
        expect(view.getByRole('group', { name: 'Bands' })).toBeVisible();
        expect(screen.queryByRole('slider', { name: 'Input gain' })).toBeNull();
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('draws the Routing splits at the session sample rate', () => {
        // 45% of 8 kHz is where the engine holds the top split.
        useCaseMocks.getAudioSampleRate.mockReturnValue(8_000);
        crustInstancesForTest = { 'crust-1': instanceWith({ multiBand: '5band' }) };
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));

        const name = '5 bands, split at 32 Hz, 80 Hz, 2 kHz and 3.6 kHz';
        expect(screen.getByRole('img', { name })).toBeInTheDocument();
    });

    it('keeps the moved Routing hit for as long as the window is open, and writes nothing for it', () => {
        render(<CrustPanel deviceId="crust-1" />);
        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Frequency of the hit' }), { key: 'PageUp' });

        fireEvent.click(screen.getByRole('tab', { name: 'Limiter' }));
        fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));

        const moved = screen.getByRole('slider', { name: 'Frequency of the hit' });
        expect(moved).toHaveAttribute('aria-valuetext', '400 Hz');
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('keeps saturation on the existing parameter carrier', () => {
        render(<CrustPanel deviceId="crust-1" />);
        fireEvent.change(screen.getByRole('combobox', { name: 'Crust section' }), { target: { value: 'Saturation' } });

        fireEvent.click(screen.getByRole('switch', { name: 'Saturation' }));
        expect(useCaseMocks.setCrustParamWithAudio).toHaveBeenCalledWith('crust-1', 'satEnabled', true);
    });

    it('should route footer meter reset through the Crust panel meter use case with the device id', () => {
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('button', { name: 'Reset' }));

        expect(useCaseMocks.resetCrustPanelMeters).toHaveBeenCalledWith('crust-1');
    });

    it('should route true peak reset through the Crust true peak use case with the device id', () => {
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('button', { name: 'Reset true peak indicator' }));

        expect(useCaseMocks.resetCrustTruePeakIndicator).toHaveBeenCalledWith('crust-1');
    });

    it('offers a chip for every oversampling factor the engine builds a stage for', () => {
        // Enumerated from the model's list rather than retyped, so a factor the
        // panel fails to render fails here.
        render(<CrustPanel deviceId="crust-1" />);

        for (const factor of CRUST_OVERSAMPLE_FACTORS) {
            const label = factor === 1 ? 'OS off' : `${factor}×`;
            expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
        }
    });

    it('dispatches the 2x numeric choice through the private gesture adapter', () => {
        const start = vi.fn(() => 1);
        const change = vi.fn(() => Promise.resolve());
        const create = vi.spyOn(gestureUseCase, 'createCrustParameterGesture').mockReturnValueOnce({
            start,
            change,
            isCurrent: () => true,
            settle: () => Promise.resolve(),
            cancel: () => undefined,
            dispose: () => undefined,
        });
        render(<CrustPanel deviceId="crust-1" />);

        fireEvent.click(screen.getByRole('button', { name: '2×' }));

        expect(create).toHaveBeenCalledWith('crust-1');
        expect(start).toHaveBeenCalledExactlyOnceWith('oversampling');
        expect(change).toHaveBeenCalledExactlyOnceWith('oversampling', 2, false, true);
        expect(useCaseMocks.setCrustParamWithAudio).not.toHaveBeenCalled();
    });

    it('claims no contentinfo landmark for its control strip', () => {
        render(<CrustPanel deviceId="crust-1" />);

        // A device panel is not page footer content: a <footer> with only <div>
        // ancestors maps to `contentinfo` and collides with the app status bar,
        // which must be the page's unique landmark.
        expect(screen.queryByRole('contentinfo')).toBeNull();
        expect(screen.getByRole('button', { name: 'Reset' })).toBeInTheDocument();
    });

    it('offers a keyboard-focusable Crust controls scroll region', () => {
        render(<CrustPanel deviceId={'crust-1'} />);
        expect(screen.getByRole('region', { name: 'Crust controls' })).toHaveAttribute('tabindex', '0');
    });

    it('uses opaque semantic foregrounds for section labels', () => {
        render(<CrustPanel deviceId="crust-1" />);

        const sectionLabel = screen.getByText('Mission control');
        expect(sectionLabel).toHaveClass('text-muted-foreground');
        expect(sectionLabel.className).not.toMatch(/text-muted-foreground\//u);
    });

    it('keeps control zone scroll container from collapsing sections with [&>*]:shrink-0', () => {
        render(<CrustPanel deviceId="crust-1" />);
        const missionControlHeader = screen.getByText('Mission control');
        const scrollContainer = missionControlHeader.closest('.overflow-y-auto');
        expect(scrollContainer).not.toBeNull();
        expect(scrollContainer).toHaveClass('[&>*]:shrink-0');
    });
});
