import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { generateMidiVariations } from '#/modules/AiGeneration/useCases';
import { notifyAiChange } from '#/modules/AiRuntime/useCases';
import { modelRegistryStore, renderQueueStore } from '#/modules/BrowserAi/stores';
import { downloadModel, KOKORO_MODEL_ENTRY, renderDdspInstrument, renderKokoroTts } from '#/modules/BrowserAi/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { openPreferencesDialog } from '#/modules/WorkspaceShell/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { ClipMidiAiSection } from '../ClipMidiAiSection';

import type { Clip } from '../../../../models/TrackViewTypes';

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({
        title,
        startSlot,
        compact,
        className,
    }: {
        title: string;
        startSlot?: React.ReactNode;
        compact?: boolean;
        className?: string;
    }) => (
        <div className={className} data-compact={compact}>
            {startSlot}
            <span>{title}</span>
        </div>
    ),
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant,
        size,
        asChild: _asChild,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) => (
        <button type="button" data-variant={variant} data-size={size} {...props}>
            {children}
        </button>
    ),
}));

vi.mock('#/modules/AiGeneration/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AiGeneration/useCases')>();
    return {
        ...actual,
        generateMidiVariations: vi.fn(),
    };
});

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/WorkspaceShell/useCases')>();
    return { ...actual, openPreferencesDialog: vi.fn() };
});

vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AiRuntime/useCases')>();
    return {
        ...actual,
        notifyAiChange: vi.fn(),
    };
});

vi.mock('#/modules/BrowserAi/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/BrowserAi/useCases')>();
    return {
        ...actual,
        downloadModel: vi.fn(),
        renderDdspInstrument: vi.fn(),
        renderKokoroTts: vi.fn(),
    };
});

vi.mock('#/modules/BrowserAi/presentations/views', () => ({
    KokoroVoiceSelector: ({
        value,
        onChange,
        disabled,
    }: {
        value: string;
        onChange: (voiceId: string) => void;
        disabled?: boolean;
    }) => (
        <select aria-label="Voice" value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
            <option value={value}>{value}</option>
        </select>
    ),
    AiRenderClipPreview: ({
        label,
        name,
    }: {
        audio: Float32Array;
        sampleRate: number;
        label: string;
        name: string;
    }) => <div data-testid="ai-render-preview">{`${label}: ${name}`}</div>,
}));

type TestMidiNote = { id: string; pitch: number; startBeat: number; duration: number; velocity: number };
type TestMidiState = { notesByClipId: Record<string, TestMidiNote[]> };

const midiStoreMock = vi.hoisted(() => ({
    state: null as TestMidiState | null,
    listeners: new Set<() => void>(),
}));

vi.mock('#/modules/MIDI/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/MIDI/stores')>();
    return {
        ...actual,
        midiStore: {
            ...actual.midiStore,
            get value() {
                return midiStoreMock.state;
            },
            getSnapshot: () => midiStoreMock.state,
            subscribeReact: (listener: () => void) => {
                midiStoreMock.listeners.add(listener);
                return () => midiStoreMock.listeners.delete(listener);
            },
        },
    };
});

describe('ClipMidiAiSection', () => {
    const mockClip: Clip = {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Test Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
    };

    const defaultProps = {
        clip: mockClip,
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        render(<ClipMidiAiSection {...defaultProps} />);
        expect(screen.getByText('AI Actions')).toBeInTheDocument();
    });

    it('should display section title', () => {
        render(<ClipMidiAiSection {...defaultProps} />);
        expect(screen.getByText('AI Variations')).toBeInTheDocument();
    });

    it('should display description text', () => {
        render(<ClipMidiAiSection {...defaultProps} />);
        expect(screen.getByText(/Generate 3 musical variations/)).toBeInTheDocument();
    });

    it('should show generate button', () => {
        render(<ClipMidiAiSection {...defaultProps} />);
        expect(screen.getByRole('button', { name: /Generate/ })).toBeInTheDocument();
    });

    it('should show correct initial button text', () => {
        render(<ClipMidiAiSection {...defaultProps} />);
        const button = screen.getByRole('button', { name: /Generate/ });
        expect(button).not.toBeDisabled();
        expect(button.textContent).toContain('Generate');
    });

    it('keeps singing synthesis unavailable without an admitted vocoder', () => {
        render(<ClipMidiAiSection {...defaultProps} />);
        expect(screen.getByRole('button', { name: 'Sung unavailable' })).toBeDisabled();
    });

    it('announces which Vocals mode is chosen', () => {
        render(<ClipMidiAiSection {...defaultProps} />);
        expect(screen.getByRole('button', { name: 'Spoken' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Sung unavailable' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('opens AI Model Manager when no DDSP instrument is ready', () => {
        render(<ClipMidiAiSection {...defaultProps} />);

        fireEvent.click(screen.getByRole('button', { name: 'Browse Instruments' }));

        expect(vi.mocked(openPreferencesDialog)).toHaveBeenCalledOnce();
    });
});

describe('ClipMidiAiSection — in-flight render staleness (audit M-250)', () => {
    const clipA: Clip = {
        id: 'clip-a',
        trackId: 'track-1',
        name: 'Clip A',
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
    };
    const clipB: Clip = { ...clipA, id: 'clip-b', name: 'Clip B' };

    const makeReadySubModel = (id: string) => ({
        id,
        name: id,
        family: 'diffsinger-acoustic' as const,
        sizeBytes: 1000,
        url: `https://example.test/${id}`,
        license: 'Apache-2.0' as const,
        attribution: 'test',
        nativeSampleRate: 44100,
        status: 'ready' as const,
        downloadProgress: 1,
    });

    const setKokoroReadyRegistry = (): void => {
        modelRegistryStore.set({
            ddspInstruments: [],
            kokoroModel: { ...makeReadySubModel('kokoro-82m'), family: 'kokoro' as const, quantization: 'q8' as const },
            diffSingerVoicebanks: [],
            vocoder: null,
            storageUsedBytes: 0,
        });
    };

    // A job is held open until the test decides how it ends, so a clip switch or a second
    // launch can be interleaved between the launch and the resolution. Gates are keyed by
    // call ordinal rather than by clip, because two launches for the same clip produce
    // identical phrase ids and cannot be told apart any other way.
    type Gate = { promise: Promise<void>; open: () => void; fail: (error: Error) => void };
    const createGate = (): Gate => {
        let open: () => void = () => undefined;
        let fail: (error: Error) => void = () => undefined;
        const promise = new Promise<void>((resolve, reject) => {
            open = resolve;
            fail = reject;
        });
        return { promise, open, fail };
    };

    type CallLog = { calls: number; held: Map<number, Gate> };
    const newCallLog = (): CallLog => ({ calls: 0, held: new Map<number, Gate>() });

    let ttsCalls = newCallLog();
    let variationCalls = newCallLog();
    const variationTokenSinks: Array<(token: string) => void> = [];

    /** Hold the Nth call to a mocked job open until the returned gate is settled. */
    const hold = (log: CallLog, callOrdinal: number): Gate => {
        const gate = createGate();
        log.held.set(callOrdinal, gate);
        return gate;
    };

    const awaitTurn = async (log: CallLog): Promise<void> => {
        log.calls += 1;
        const gate = log.held.get(log.calls);
        if (gate) {
            await gate.promise;
        }
    };

    /** Settle a held job and let every queued continuation run before asserting. */
    const settleJobs = async (settle: () => void): Promise<void> => {
        await act(async () => {
            settle();
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
    };

    const makeRenderOutput = () => ({
        audio: new Float32Array([0.25, -0.25]),
        sampleRate: 44100,
        provenance: {
            modelId: 'test-model',
            renderQuality: 'standard' as const,
            renderedAt: 0,
            tier: 'browser-preview' as const,
        },
    });

    const installTtsMock = (): void => {
        vi.mocked(renderKokoroTts).mockImplementation(async () => {
            await awaitTurn(ttsCalls);
            return makeRenderOutput();
        });
    };

    const installVariationsMock = (): void => {
        vi.mocked(generateMidiVariations).mockImplementation(
            async (_clipId: string, options?: { onToken?: (token: string) => void }) => {
                if (options?.onToken) {
                    variationTokenSinks.push(options.onToken);
                }
                await awaitTurn(variationCalls);
                return 3;
            }
        );
    };

    /** The one render button in the Vocals card, whichever branch it is currently showing. */
    const renderButton = (): HTMLElement => screen.getByRole('button', { name: /Rendering…|Render 3 Alternatives/ });

    /** The one button in the AI Variations card, whichever branch it is currently showing. */
    const variationsButton = (): HTMLElement => screen.getByRole('button', { name: /Generat|Streaming/ });

    /** Type text into the TTS field and press Render — the user's launch gesture. */
    const launchTtsRender = (text: string): void => {
        fireEvent.change(screen.getByLabelText('TTS text'), { target: { value: text } });
        fireEvent.click(screen.getByRole('button', { name: /Render 3 Alternatives/ }));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        midiStoreMock.state = null;
        ttsCalls = newCallLog();
        variationCalls = newCallLog();
        variationTokenSinks.length = 0;
    });

    afterEach(() => {
        // vi.clearAllMocks() clears recorded calls but KEEPS implementations, and there is no
        // global mock reset. Without this, an implementation installed by one test leaks into
        // every later test in the file.
        vi.mocked(renderKokoroTts).mockReset();
        vi.mocked(generateMidiVariations).mockReset();
        modelRegistryStore.set({
            ddspInstruments: [],
            kokoroModel: null,
            diffSingerVoicebanks: [],
            vocoder: null,
            storageUsedBytes: 0,
        });
    });

    // A launch stops owning the panel two independent ways, and both are driven in both
    // directions here:
    //
    //   identity     — the panel moved to another clip   (`renderedClipIdRef` vs `launchClipId`)
    //   supersession — a newer launch replaced this one  (`signal.aborted`)
    //
    // Supersession is reachable because the clip-change reset clears the in-flight flags, so an
    // A→B→A round trip re-enables a button whose first job is still running. Every absence
    // assertion below is pinned by a positive twin, so "never write anything back" would red the
    // pair rather than pass it.

    it('downloads Kokoro through its exact artifact manifest', () => {
        render(<ClipMidiAiSection clip={clipA} />);

        fireEvent.click(screen.getByRole('button', { name: /Download Voice Model/ }));

        expect(vi.mocked(downloadModel)).toHaveBeenCalledWith({
            modelId: KOKORO_MODEL_ENTRY.id,
            family: KOKORO_MODEL_ENTRY.family,
            url: KOKORO_MODEL_ENTRY.url,
            sizeBytes: KOKORO_MODEL_ENTRY.sizeBytes,
            sha256: KOKORO_MODEL_ENTRY.sha256,
        });
    });

    it('discards a TTS render that resolves after a clip switch (audit M-250)', async () => {
        setKokoroReadyRegistry();
        installTtsMock();
        const abandoned = hold(ttsCalls, 1);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('hello world');
        expect(vi.mocked(renderKokoroTts)).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ phraseId: 'clip-a-tts-A' })
        );

        rerender(<ClipMidiAiSection clip={clipB} />);
        await settleJobs(() => abandoned.open());

        // Mutation that reds this test: delete the `if (!stillOwnsPanel(…)) return;` after the
        // await in handlePreviewVoice — clip A's vocals then paint onto clip B's panel.
        expect(screen.queryAllByTestId('ai-render-preview')).toHaveLength(0);
        expect(vi.mocked(notifyAiChange)).not.toHaveBeenCalled();
        // The abandoned launch must also stop queueing its remaining variants.
        expect(vi.mocked(renderKokoroTts)).toHaveBeenCalledTimes(1);
    });

    it('applies a TTS render to the panel when the clip did not change (presence pin)', async () => {
        setKokoroReadyRegistry();
        installTtsMock();
        const gate = hold(ttsCalls, 1);
        render(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('hello world');
        await settleJobs(() => gate.open());

        // Mutation that reds this test: make the ownership check unconditional (`return;` after
        // the await) — the guard can fail in the "keep" direction too.
        expect(screen.getAllByTestId('ai-render-preview').map((row) => row.textContent)).toEqual([
            'A: af_heart · hello world',
            'B: af_heart · hello world',
            'C: af_heart · hello world',
        ]);
        expect(vi.mocked(notifyAiChange)).toHaveBeenCalledWith('Vocal preview ready', [
            '3 alternatives rendered — drag one onto an audio track',
        ]);
        expect(vi.mocked(renderKokoroTts)).toHaveBeenCalledTimes(3);
    });

    it('does not report a TTS failure that arrives after a clip switch (audit M-250)', async () => {
        setKokoroReadyRegistry();
        installTtsMock();
        const abandoned = hold(ttsCalls, 1);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('hello world');

        rerender(<ClipMidiAiSection clip={clipB} />);
        await settleJobs(() => abandoned.fail(new Error('ONNX session crashed')));

        // Mutation that reds this test: delete the ownership check from the catch in
        // handlePreviewVoice — clip B gets an error toast about clip A's render.
        expect(vi.mocked(notifyUser)).not.toHaveBeenCalled();
    });

    it('reports a TTS failure that arrives while the clip is still selected (presence pin)', async () => {
        setKokoroReadyRegistry();
        installTtsMock();
        const gate = hold(ttsCalls, 1);
        render(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('hello world');

        await settleJobs(() => gate.fail(new Error('ONNX session crashed')));

        // Mutation that reds this test: make the catch check unconditional (`return;` before
        // notifyUser) — genuine failures on the current clip would then be swallowed.
        expect(vi.mocked(notifyUser)).toHaveBeenCalledWith('ONNX session crashed', 'error');
    });

    // renderKokoroTts refuses text the Kokoro tokenizer truncated. The panel must show that
    // refusal as an error and must NOT announce "Vocal preview ready" for audio that only
    // contains the text's prefix.
    it('reports a Kokoro truncation refusal instead of announcing a vocal preview', async () => {
        setKokoroReadyRegistry();
        vi.mocked(renderKokoroTts).mockRejectedValue(
            new Error(
                'Vocal preview text too long — Kokoro input truncated: 700 tokens exceeded the 510-token limit, 190 dropped from the end. Shorten the text and render again.'
            )
        );
        render(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('far too much text');

        await settleJobs(() => undefined);

        // Mutation that reds this test: announce success regardless of the render outcome, or
        // swallow the rejection — the user would see "Vocal preview ready" though the ending
        // words were never synthesized.
        expect(vi.mocked(notifyUser)).toHaveBeenCalledWith(expect.stringContaining('510-token limit'), 'error');
        expect(vi.mocked(notifyAiChange)).not.toHaveBeenCalled();
        expect(screen.queryAllByTestId('ai-render-preview')).toHaveLength(0);
    });

    it("keeps the new clip's TTS spinner running when the abandoned render settles (audit M-250)", async () => {
        setKokoroReadyRegistry();
        installTtsMock();
        const abandoned = hold(ttsCalls, 1);
        hold(ttsCalls, 2);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('hello world');

        rerender(<ClipMidiAiSection clip={clipB} />);
        launchTtsRender('second take');
        expect(vi.mocked(renderKokoroTts)).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ phraseId: 'clip-b-tts-A' })
        );

        await settleJobs(() => abandoned.open());

        // Mutation that reds this test: drop the ownership check around setIsRenderingTts(false)
        // in the finally — clip A's launch then returns clip B's button to "Render 3
        // Alternatives" while clip B is still rendering.
        expect(renderButton().textContent).toContain('Rendering…');
        expect(screen.getByText('Rendering…')).toHaveClass('text-text-secondary!');
    });

    // Same-clip supersession. The clip-change reset clears isRenderingTts, so an
    // A→B→A round trip re-enables the render button while the first job is still in flight —
    // `launchClipId` is identical for both launches and cannot separate them.

    it('discards a TTS launch superseded by a newer launch on the same clip (audit M-250)', async () => {
        setKokoroReadyRegistry();
        installTtsMock();
        const superseded = hold(ttsCalls, 1);
        hold(ttsCalls, 2);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('first take');

        rerender(<ClipMidiAiSection clip={clipB} />);
        rerender(<ClipMidiAiSection clip={clipA} />);
        launchTtsRender('second take');
        expect(vi.mocked(renderKokoroTts)).toHaveBeenCalledTimes(2);

        await settleJobs(() => superseded.open());

        // Mutation that reds this test: drop `ttsLaunchRef.current?.abort()` from the launch in
        // handlePreviewVoice, or drop the `signal.aborted` branch from stillOwnsPanel — the
        // first launch then paints its previews and stops the second launch's spinner.
        expect(screen.queryAllByTestId('ai-render-preview')).toHaveLength(0);
        expect(vi.mocked(notifyAiChange)).not.toHaveBeenCalled();
        expect(renderButton().textContent).toContain('Rendering…');
    });

    // MIDI variations. Same defect, same panel, and the most reachable of the three: the button
    // is gated only on isGeneratingVariations, so no typing or mode switch is needed to relaunch.

    it('does not announce variations that finish after a clip switch (audit M-250)', async () => {
        installVariationsMock();
        const abandoned = hold(variationCalls, 1);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());
        expect(vi.mocked(generateMidiVariations)).toHaveBeenCalledWith('clip-a', expect.anything());

        rerender(<ClipMidiAiSection clip={clipB} />);
        await settleJobs(() => abandoned.open());

        // Mutation that reds this test: delete the ownership check before notifyAiChange in
        // handleGenerateVariations — clip A's variations are announced on clip B's panel.
        expect(vi.mocked(notifyAiChange)).not.toHaveBeenCalled();
    });

    it('announces variations that finish while the clip is still selected (presence pin)', async () => {
        installVariationsMock();
        const gate = hold(variationCalls, 1);
        render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());

        await settleJobs(() => gate.open());

        // Mutation that reds this test: make that ownership check unconditional (`return;`
        // before notifyAiChange) — successful generations would announce nothing.
        expect(vi.mocked(notifyAiChange)).toHaveBeenCalledWith('MIDI variations generated', [
            '3 variations created as alternative clips',
        ]);
    });

    it("keeps an abandoned generation out of the new clip's streaming readout (audit M-250)", async () => {
        installVariationsMock();
        hold(variationCalls, 1);
        hold(variationCalls, 2);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());

        rerender(<ClipMidiAiSection clip={clipB} />);
        fireEvent.click(variationsButton());

        const abandonedOnToken = variationTokenSinks[0];
        const currentOnToken = variationTokenSinks[1];
        act(() => currentOnToken!('12345'));
        act(() => abandonedOnToken!('XXXXXXXXXX'));

        // Mutation that reds this test: delete the ownership check inside the onToken callback —
        // clip A's ten streamed characters inflate clip B's readout to "Streaming… 15 chars".
        expect(variationsButton().textContent).toContain('Streaming… 5 chars');
    });

    it('does not report a variation failure that arrives after a clip switch (audit M-250)', async () => {
        installVariationsMock();
        const abandoned = hold(variationCalls, 1);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());

        rerender(<ClipMidiAiSection clip={clipB} />);
        await settleJobs(() => abandoned.fail(new Error('provider refused the request')));

        // Mutation that reds this test: delete the ownership check from the catch in
        // handleGenerateVariations — clip B gets an error toast about clip A's generation.
        expect(vi.mocked(notifyUser)).not.toHaveBeenCalled();
    });

    it('reports a variation failure that arrives while the clip is still selected (presence pin)', async () => {
        installVariationsMock();
        const gate = hold(variationCalls, 1);
        render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());

        await settleJobs(() => gate.fail(new Error('provider refused the request')));

        // Mutation that reds this test: make that catch check unconditional (`return;` before
        // notifyUser) — genuine failures on the current clip would then be swallowed.
        expect(vi.mocked(notifyUser)).toHaveBeenCalledWith('provider refused the request', 'error');
    });

    it("keeps the new clip's variation spinner running when the abandoned generation settles (audit M-250)", async () => {
        installVariationsMock();
        const abandoned = hold(variationCalls, 1);
        hold(variationCalls, 2);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());

        rerender(<ClipMidiAiSection clip={clipB} />);
        fireEvent.click(variationsButton());

        await settleJobs(() => abandoned.open());

        // Mutation that reds this test: drop the ownership check around
        // setIsGeneratingVariations(false) in the finally — clip A's launch then returns clip
        // B's button to "Generate" while clip B is still generating.
        expect(variationsButton().textContent).toContain('Generating…');
        expect(screen.getByText('Generating…')).toHaveClass('text-text-secondary!');
    });

    it('discards a variation launch superseded by a newer launch on the same clip (audit M-250)', async () => {
        installVariationsMock();
        const superseded = hold(variationCalls, 1);
        hold(variationCalls, 2);
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());

        rerender(<ClipMidiAiSection clip={clipB} />);
        rerender(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(variationsButton());
        expect(vi.mocked(generateMidiVariations)).toHaveBeenCalledTimes(2);

        await settleJobs(() => superseded.open());

        // Mutation that reds this test: drop `variationsLaunchRef.current?.abort()` from the
        // launch in handleGenerateVariations, or drop the `signal.aborted` branch from
        // stillOwnsPanel — the first launch then announces and stops the second's spinner.
        expect(vi.mocked(notifyAiChange)).not.toHaveBeenCalled();
        expect(variationsButton().textContent).toContain('Generating…');
    });
});

describe('ClipMidiAiSection — DDSP instrument preview', () => {
    type DdspInstrumentFixture = NonNullable<typeof modelRegistryStore.value>['ddspInstruments'][number];

    const clipA: Clip = {
        id: 'ddsp-clip-a',
        trackId: 'track-1',
        name: 'DDSP Clip A',
        startBeat: 8,
        endBeat: 12,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
    };
    const clipB: Clip = { ...clipA, id: 'ddsp-clip-b', name: 'DDSP Clip B' };
    const violin: DdspInstrumentFixture = {
        id: 'ddsp-violin',
        name: 'Violin',
        family: 'ddsp' as const,
        instrument: 'violin',
        url: 'https://example.test/violin/model.json',
        sizeBytes: 4,
        license: 'Unverified' as const,
        attribution: 'Magenta',
        nativeSampleRate: 16_000,
        frameRate: 250,
        artifactVersion: 'v1',
        status: 'ready' as const,
        downloadProgress: 1,
    };
    const flute = { ...violin, id: 'ddsp-flute', name: 'Flute', instrument: 'flute' };

    type Gate = { fail: (error: Error) => void; open: () => void; promise: Promise<void> };
    const createGate = (): Gate => {
        let open: () => void = () => undefined;
        let fail: (error: Error) => void = () => undefined;
        const promise = new Promise<void>((resolve, reject) => {
            open = resolve;
            fail = reject;
        });
        return { promise, open, fail };
    };
    const renderOutput = () => ({
        audio: new Float32Array([0.25, -0.25]),
        backend: 'webgpu' as const,
        sampleRate: 44_100,
        provenance: {
            modelId: 'ddsp-violin',
            renderQuality: 'standard' as const,
            renderedAt: 0,
            tier: 'browser-preview' as const,
        },
    });
    const setRegistry = (instruments: DdspInstrumentFixture[] = [violin]): void => {
        modelRegistryStore.set({
            ddspInstruments: instruments,
            kokoroModel: null,
            diffSingerVoicebanks: [],
            vocoder: null,
            storageUsedBytes: 0,
        });
    };
    const publishNotes = (notesByClipId: Record<string, TestMidiNote[]>): void => {
        act(() => {
            midiStoreMock.state = { notesByClipId };
            for (const listener of midiStoreMock.listeners) {
                listener();
            }
        });
    };
    const instrumentButton = (): HTMLElement => screen.getByRole('button', { name: /Rendering…|Render Instrument/ });
    const settle = async (action: () => void): Promise<void> => {
        await act(async () => {
            action();
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
    };

    beforeEach(() => {
        vi.clearAllMocks();
        midiStoreMock.state = { notesByClipId: {} };
        midiStoreMock.listeners.clear();
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState });
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        renderQueueStore.set({ entries: [], cachedPhraseIds: [], phraseStatusMap: {} });
    });

    afterEach(() => {
        vi.mocked(renderDdspInstrument).mockReset();
        modelRegistryStore.set({
            ddspInstruments: [],
            kokoroModel: null,
            diffSingerVoicebanks: [],
            vocoder: null,
            storageUsedBytes: 0,
        });
        midiStoreMock.listeners.clear();
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        renderQueueStore.set({ entries: [], cachedPhraseIds: [], phraseStatusMap: {} });
    });

    it('selects only ready instruments and renders exact clipped MIDI timing with the canonical phrase id', async () => {
        setRegistry([violin, { ...flute, status: 'downloading' as const }]);
        transportStore.set({ ...defaultTransportState, tempo: 120 });
        tempoMapStore.set({
            changes: [
                { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'ramp', beat: 10, tempo: 60, curve: 'linear' },
                { id: 'target', beat: 12, tempo: 120, curve: 'instant' },
            ],
        });
        publishNotes({
            [clipA.id]: [
                { id: 'left', pitch: 60, velocity: 100, startBeat: -1, duration: 2 },
                { id: 'ramp', pitch: 64, velocity: 90, startBeat: 1, duration: 2 },
                { id: 'outside', pitch: 67, velocity: 80, startBeat: 5, duration: 1 },
            ],
        });
        vi.mocked(renderDdspInstrument).mockResolvedValue(renderOutput());

        render(<ClipMidiAiSection clip={clipA} />);

        expect(screen.getByRole('option', { name: 'Violin' })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Flute' })).not.toBeInTheDocument();
        fireEvent.click(instrumentButton());

        await screen.findByTestId('ai-render-preview');
        expect(vi.mocked(renderDdspInstrument)).toHaveBeenCalledWith({
            phraseId: 'ddsp-clip-a-ddsp',
            instrumentId: 'ddsp-violin',
            durationSec: expect.closeTo(1 + 2 * Math.LN2, 9),
            notes: [
                { pitch: 60, velocity: 100, startSec: 0, durationSec: 0.5 },
                { pitch: 64, velocity: 90, startSec: 0.5, durationSec: expect.closeTo(0.5 + 2 * Math.log(1.5), 9) },
            ],
            signal: expect.any(AbortSignal),
        });
        expect(screen.getByTestId('ai-render-preview')).toHaveTextContent('DDSP: Violin');
        expect(vi.mocked(notifyAiChange)).toHaveBeenCalledWith('Instrument render complete', expect.any(Array));
    });

    it('preserves a ready selection and renders its selected instrument id', async () => {
        setRegistry([violin, flute]);
        publishNotes({ [clipA.id]: [{ id: 'note', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] });
        vi.mocked(renderDdspInstrument).mockResolvedValue(renderOutput());
        render(<ClipMidiAiSection clip={clipA} />);

        fireEvent.change(screen.getByLabelText('DDSP instrument'), { target: { value: 'ddsp-flute' } });
        fireEvent.click(instrumentButton());

        await screen.findByTestId('ai-render-preview');
        expect(vi.mocked(renderDdspInstrument)).toHaveBeenCalledWith(
            expect.objectContaining({ instrumentId: 'ddsp-flute', signal: expect.any(AbortSignal) })
        );
        expect(screen.getByTestId('ai-render-preview')).toHaveTextContent('DDSP: Flute');
    });

    it('does not render when clipping leaves no notes', () => {
        setRegistry();
        publishNotes({ [clipA.id]: [{ id: 'outside', pitch: 60, velocity: 100, startBeat: 8, duration: 1 }] });
        render(<ClipMidiAiSection clip={clipA} />);

        fireEvent.click(instrumentButton());

        expect(vi.mocked(renderDdspInstrument)).not.toHaveBeenCalled();
        expect(vi.mocked(notifyUser)).toHaveBeenCalledWith('No MIDI notes in this clip to render', 'error');
    });

    it('projects slipped MIDI through the scheduler projection before converting it to seconds', async () => {
        setRegistry();
        const slippedClip = { ...clipA, midiOffsetBeats: 2 };
        publishNotes({ [slippedClip.id]: [{ id: 'slipped', pitch: 60, velocity: 100, startBeat: 2, duration: 1 }] });
        vi.mocked(renderDdspInstrument).mockResolvedValue(renderOutput());

        render(<ClipMidiAiSection clip={slippedClip} />);
        fireEvent.click(instrumentButton());

        await screen.findByTestId('ai-render-preview');
        expect(vi.mocked(renderDdspInstrument)).toHaveBeenCalledWith(
            expect.objectContaining({ notes: [{ pitch: 60, velocity: 100, startSec: 0, durationSec: 0.5 }] })
        );
    });

    it('projects every visible loop occurrence without dropping or duplicating a seam note', async () => {
        setRegistry();
        const loopedClip = { ...clipA, startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 };
        publishNotes({ [loopedClip.id]: [{ id: 'seam', pitch: 60, velocity: 100, startBeat: 3.5, duration: 1 }] });
        vi.mocked(renderDdspInstrument).mockResolvedValue(renderOutput());

        render(<ClipMidiAiSection clip={loopedClip} />);
        fireEvent.click(instrumentButton());

        await screen.findByTestId('ai-render-preview');
        expect(vi.mocked(renderDdspInstrument)).toHaveBeenCalledWith(
            expect.objectContaining({
                notes: [
                    { pitch: 60, velocity: 100, startSec: 0, durationSec: 0.25 },
                    { pitch: 60, velocity: 100, startSec: 1.75, durationSec: 0.25 },
                    { pitch: 60, velocity: 100, startSec: 2, durationSec: 0.25 },
                    { pitch: 60, velocity: 100, startSec: 3.75, durationSec: 0.25 },
                ],
            })
        );
    });

    it.each([
        [
            'notes',
            (_view: ReturnType<typeof render>) =>
                publishNotes({ [clipA.id]: [{ id: 'changed', pitch: 67, velocity: 100, startBeat: 0, duration: 1 }] }),
        ],
        [
            'bounds',
            (view: ReturnType<typeof render>) => view.rerender(<ClipMidiAiSection clip={{ ...clipA, endBeat: 13 }} />),
        ],
        ['version', () => act(() => setRegistry([{ ...violin, artifactVersion: 'v2' }]))],
        ['readiness', () => act(() => setRegistry([]))],
        ['default tempo', () => act(() => transportStore.set({ ...defaultTransportState, tempo: 90 }))],
        [
            'tempo step',
            () => act(() => tempoMapStore.set({ changes: [{ id: 'step', beat: 9, tempo: 90, curve: 'instant' }] })),
        ],
        [
            'tempo ramp',
            () =>
                act(() =>
                    tempoMapStore.set({
                        changes: [
                            { id: 'ramp', beat: 8, tempo: 90, curve: 'linear' },
                            { id: 'target', beat: 12, tempo: 120, curve: 'instant' },
                        ],
                    })
                ),
        ],
    ])('cancels and stales a DDSP request after a same-clip %s source change', async (_label, mutate) => {
        setRegistry();
        publishNotes({ [clipA.id]: [{ id: 'note', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] });
        const pending = createGate();
        let signal: AbortSignal | undefined;
        vi.mocked(renderDdspInstrument).mockImplementationOnce(async (input) => {
            signal = input.signal;
            await pending.promise;
            return renderOutput();
        });
        const view = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());

        await act(async () => {
            mutate(view);
        });

        await vi.waitFor(() => expect(signal?.aborted).toBe(true));
        await settle(pending.open);
        expect(screen.queryByTestId('ai-render-preview')).not.toBeInTheDocument();
        expect(vi.mocked(notifyAiChange)).not.toHaveBeenCalled();
    });

    it('keeps a request when an unrelated clip or playhead changes', async () => {
        setRegistry();
        publishNotes({
            [clipA.id]: [{ id: 'note-a', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }],
            [clipB.id]: [{ id: 'note-b', pitch: 62, velocity: 100, startBeat: 0, duration: 1 }],
        });
        const pending = createGate();
        let signal: AbortSignal | undefined;
        vi.mocked(renderDdspInstrument).mockImplementationOnce(async (input) => {
            signal = input.signal;
            await pending.promise;
            return renderOutput();
        });
        render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());

        publishNotes({
            [clipA.id]: [{ id: 'note-a', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }],
            [clipB.id]: [{ id: 'note-b', pitch: 65, velocity: 100, startBeat: 0, duration: 1 }],
        });
        act(() => transportStore.set({ ...defaultTransportState, playheadPosition: 3 }));

        expect(signal?.aborted).toBe(false);
        await settle(pending.open);
        expect(screen.getByTestId('ai-render-preview')).toHaveTextContent('DDSP: Violin');
    });

    it('keeps a request for source edits outside the effective DDSP input', async () => {
        setRegistry();
        tempoMapStore.set({ changes: [{ id: 'base-a', beat: 0, tempo: 120, curve: 'instant' }] });
        publishNotes({ [clipA.id]: [{ id: 'inside', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] });
        const pending = createGate();
        let signal: AbortSignal | undefined;
        vi.mocked(renderDdspInstrument).mockImplementationOnce(async (input) => {
            signal = input.signal;
            await pending.promise;
            return renderOutput();
        });
        render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());

        publishNotes({
            [clipA.id]: [
                { id: 'inside', pitch: 60, velocity: 100, startBeat: 0, duration: 1 },
                { id: 'outside', pitch: 64, velocity: 100, startBeat: 8, duration: 1 },
            ],
        });
        act(() =>
            tempoMapStore.set({
                changes: [
                    { id: 'base-b', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'after', beat: 16, tempo: 90, curve: 'linear' },
                ],
            })
        );

        expect(signal?.aborted).toBe(false);
        await settle(pending.open);
        expect(screen.getByTestId('ai-render-preview')).toHaveTextContent('DDSP: Violin');
    });

    it('cancels a DDSP request when a committed clip groove changes its projected notes', async () => {
        setRegistry();
        publishNotes({ [clipA.id]: [{ id: 'grooved', pitch: 60, velocity: 100, startBeat: 0.25, duration: 1 }] });
        const pending = createGate();
        let signal: AbortSignal | undefined;
        vi.mocked(renderDdspInstrument).mockImplementationOnce(async (input) => {
            signal = input.signal;
            await pending.promise;
            return renderOutput();
        });
        render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());

        act(() => {
            grooveTemplateStore.set({
                ...structuredClone(defaultGrooveTemplateState),
                assignments: [{ consumerType: 'clip', consumerId: clipA.id, templateId: 'swing-light', amount: 1 }],
            });
        });

        await vi.waitFor(() => expect(signal?.aborted).toBe(true));
        await settle(pending.open);
        expect(screen.queryByTestId('ai-render-preview')).not.toBeInTheDocument();
    });

    it('invalidates a completed preview when the inspector remounts with a changed effective source', async () => {
        setRegistry();
        publishNotes({ [clipA.id]: [{ id: 'note', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] });
        renderQueueStore.set({
            entries: [],
            cachedPhraseIds: [],
            phraseStatusMap: { 'ddsp-clip-a-ddsp': 'preview' },
        });
        vi.mocked(renderDdspInstrument).mockResolvedValue(renderOutput());
        const { unmount } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());
        await screen.findByTestId('ai-render-preview');
        unmount();

        act(() => transportStore.set({ ...defaultTransportState, tempo: 90 }));
        render(<ClipMidiAiSection clip={clipA} />);

        expect(renderQueueStore.value?.phraseStatusMap['ddsp-clip-a-ddsp']).toBe('stale');
    });

    it('clears a completed preview and stales its canonical phrase after a mounted source change', async () => {
        setRegistry();
        publishNotes({ [clipA.id]: [{ id: 'note', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] });
        renderQueueStore.set({
            entries: [],
            cachedPhraseIds: [],
            phraseStatusMap: { 'ddsp-clip-a-ddsp': 'preview' },
        });
        vi.mocked(renderDdspInstrument).mockResolvedValue(renderOutput());

        render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());
        await screen.findByTestId('ai-render-preview');

        act(() => transportStore.set({ ...defaultTransportState, tempo: 90 }));

        expect(screen.queryByTestId('ai-render-preview')).not.toBeInTheDocument();
        expect(renderQueueStore.value?.phraseStatusMap['ddsp-clip-a-ddsp']).toBe('stale');
    });

    it('drops a request during the source-change commit before its pending render settles', async () => {
        setRegistry();
        publishNotes({ [clipA.id]: [{ id: 'note', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] });
        const pending = createGate();
        vi.mocked(renderDdspInstrument).mockImplementationOnce(async () => {
            await pending.promise;
            return renderOutput();
        });
        const { rerender } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());

        act(() => {
            rerender(<ClipMidiAiSection clip={{ ...clipA, endBeat: 13 }} />);
        });
        await settle(pending.open);

        expect(screen.queryByTestId('ai-render-preview')).not.toBeInTheDocument();
        expect(vi.mocked(notifyAiChange)).not.toHaveBeenCalled();
    });

    it('aborts on unmount and rejects A-to-B-to-A stale work without clearing the current spinner', async () => {
        setRegistry();
        publishNotes({
            [clipA.id]: [{ id: 'note-a', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }],
            [clipB.id]: [{ id: 'note-b', pitch: 62, velocity: 100, startBeat: 0, duration: 1 }],
        });
        const abandoned = createGate();
        const current = createGate();
        let firstSignal: AbortSignal | undefined;
        vi.mocked(renderDdspInstrument)
            .mockImplementationOnce(async (input) => {
                firstSignal = input.signal;
                await abandoned.promise;
                return renderOutput();
            })
            .mockImplementationOnce(async () => {
                await current.promise;
                return renderOutput();
            });
        const { rerender, unmount } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());
        rerender(<ClipMidiAiSection clip={clipB} />);
        rerender(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());

        await settle(() => abandoned.fail(new Error('stale failure')));
        expect(firstSignal?.aborted).toBe(true);
        expect(vi.mocked(notifyUser)).not.toHaveBeenCalled();
        expect(instrumentButton()).toHaveTextContent('Rendering…');
        expect(screen.getByText('Rendering…')).toHaveClass('text-text-secondary!');
        await settle(current.open);
        expect(screen.getByTestId('ai-render-preview')).toHaveTextContent('DDSP: Violin');

        unmount();
    });

    it('aborts an in-flight DDSP request on unmount', () => {
        setRegistry();
        publishNotes({ [clipA.id]: [{ id: 'note-a', pitch: 60, velocity: 100, startBeat: 0, duration: 1 }] });
        const pending = createGate();
        let signal: AbortSignal | undefined;
        vi.mocked(renderDdspInstrument).mockImplementationOnce(async (input) => {
            signal = input.signal;
            await pending.promise;
            return renderOutput();
        });
        const { unmount } = render(<ClipMidiAiSection clip={clipA} />);
        fireEvent.click(instrumentButton());

        unmount();

        expect(signal?.aborted).toBe(true);
    });
});

// A spoken preview must ask Kokoro to fit the clip's integrated tempo-map span
// (secondsBetweenBeats over clip.startBeat→clip.endBeat with the transport fallback), because
// renderKokoroTts resamples its final PCM to the requested targetDurationSec. A flat-rate
// fallback (`changes[0]?.tempo ?? 120`) would ignore both the transport tempo and every marker or
// ramp the clip crosses. The render boundary is mocked, so these tests observe the requested
// duration, not the resampled PCM length.
describe('ClipMidiAiSection — spoken preview duration (issue #3767)', () => {
    const makeClip = (overrides: Partial<Clip> = {}): Clip => ({
        id: 'tts-clip',
        trackId: 'track-1',
        name: 'TTS Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
        ...overrides,
    });

    const setKokoroReady = (): void => {
        modelRegistryStore.set({
            ddspInstruments: [],
            kokoroModel: {
                id: 'kokoro-82m',
                name: 'kokoro-82m',
                family: 'kokoro' as const,
                sizeBytes: 1000,
                url: 'https://example.test/kokoro',
                license: 'Apache-2.0' as const,
                attribution: 'test',
                nativeSampleRate: 24_000,
                status: 'ready' as const,
                downloadProgress: 1,
                quantization: 'q8' as const,
            },
            diffSingerVoicebanks: [],
            vocoder: null,
            storageUsedBytes: 0,
        });
    };

    const makeRenderOutput = () => ({
        audio: new Float32Array([0.25, -0.25]),
        sampleRate: 44_100,
        provenance: {
            modelId: 'test-model',
            renderQuality: 'standard' as const,
            renderedAt: 0,
            tier: 'browser-preview' as const,
        },
    });

    const requestedDurations = (): Array<number | undefined> =>
        vi.mocked(renderKokoroTts).mock.calls.map((call) => call[0].targetDurationSec);

    /** Mount the panel for one clip, type preview text, and press the render button. */
    const launchSpokenRender = (clip: Clip): void => {
        render(<ClipMidiAiSection clip={clip} />);
        fireEvent.change(screen.getByLabelText('TTS text'), { target: { value: 'spoken preview' } });
        fireEvent.click(screen.getByRole('button', { name: /Render 3 Alternatives/ }));
    };

    /** Flush the three sequential mock renders inside act so their state updates are covered. */
    const settleRenders = async (): Promise<void> => {
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        await screen.findAllByTestId('ai-render-preview');
    };

    beforeEach(() => {
        vi.clearAllMocks();
        midiStoreMock.state = null;
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState });
    });

    afterEach(() => {
        vi.mocked(renderKokoroTts).mockReset();
        modelRegistryStore.set({
            ddspInstruments: [],
            kokoroModel: null,
            diffSingerVoicebanks: [],
            vocoder: null,
            storageUsedBytes: 0,
        });
    });

    it('asks all three spoken alternatives to fit four seconds on an empty map at 60 BPM (issue repro)', async () => {
        setKokoroReady();
        transportStore.set({ ...defaultTransportState, tempo: 60 });
        vi.mocked(renderKokoroTts).mockResolvedValue(makeRenderOutput());

        launchSpokenRender(makeClip());
        await settleRenders();

        // Mutation that reds this test: restore the old flat-rate line
        // (`tempoMapStore.value?.changes[0]?.tempo ?? 120`) — the empty map then falls back to
        // 120 and the four-beat clip is asked to fit two seconds.
        expect(requestedDurations()).toEqual([4, 4, 4]);
        // The duration fix must not disturb the voice and per-variant speed alternatives.
        expect(vi.mocked(renderKokoroTts).mock.calls.map((call) => call[0].speakerId)).toEqual([
            'af_heart',
            'af_heart',
            'af_heart',
        ]);
        expect(vi.mocked(renderKokoroTts).mock.calls.map((call) => call[0].speed)).toEqual([0.95, 1, 1.05]);
    });

    it('integrates a marker inside the clip and ignores the tempo before its start beat', async () => {
        setKokoroReady();
        tempoMapStore.set({
            changes: [
                { id: 'intro', beat: 0, tempo: 30, curve: 'instant' },
                { id: 'marker', beat: 8, tempo: 120, curve: 'instant' },
                { id: 'half', beat: 10, tempo: 60, curve: 'instant' },
            ],
        });
        vi.mocked(renderKokoroTts).mockResolvedValue(makeRenderOutput());

        launchSpokenRender(makeClip({ startBeat: 8, endBeat: 12 }));
        await settleRenders();

        // Beats 8–10 at 120 BPM plus beats 10–12 at 60 BPM. The 30 BPM intro before the clip's
        // start beat must not leak in; the old line read changes[0].tempo = 30 → eight seconds.
        expect(requestedDurations()).toEqual([3, 3, 3]);
    });

    it('integrates a linear ramp across the clip per secondsBetweenBeats semantics', async () => {
        setKokoroReady();
        tempoMapStore.set({
            changes: [
                { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'ramp', beat: 10, tempo: 60, curve: 'linear' },
                { id: 'target', beat: 12, tempo: 120, curve: 'instant' },
            ],
        });
        vi.mocked(renderKokoroTts).mockResolvedValue(makeRenderOutput());

        launchSpokenRender(makeClip({ startBeat: 8, endBeat: 12 }));
        await settleRenders();

        // One flat second at 120 BPM, then the log integral of the 120→60 ramp over beats
        // 10–12 (1 + 2·ln 2).
        for (const targetDurationSec of requestedDurations()) {
            expect(targetDurationSec).toBeCloseTo(1 + 2 * Math.LN2, 9);
        }
    });

    it('falls back to the live transport tempo when the tempo map is empty', async () => {
        setKokoroReady();
        transportStore.set({ ...defaultTransportState, tempo: 90 });
        vi.mocked(renderKokoroTts).mockResolvedValue(makeRenderOutput());

        launchSpokenRender(makeClip({ endBeat: 8 }));
        await settleRenders();

        // An empty map consults the default tempo, which is the transport's current value:
        // eight beats at 90 BPM. The old constant-120 line would have asked for four seconds.
        for (const targetDurationSec of requestedDurations()) {
            expect(targetDurationSec).toBeCloseTo(16 / 3, 12);
        }
    });
});
