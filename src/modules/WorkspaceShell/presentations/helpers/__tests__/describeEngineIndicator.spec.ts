import { describe, expect, it } from 'vitest';

import { describeEngineIndicator } from '../describeEngineIndicator';

type Input = Parameters<typeof describeEngineIndicator>[0];
type NativeDiagnostics = NonNullable<Input['nativeStatus']['diagnostics']>;

const webAudio = (state: Input['engineInfo']['state']): Input['engineInfo'] => ({
    isReady: true,
    sampleRate: 48_000,
    state,
    masterGain: 1,
    currentTime: 0,
    baseLatency: 0,
    outputLatency: 0,
});

const nativeDiagnostics = (facts: Partial<NativeDiagnostics>): NativeDiagnostics => ({
    running: true,
    schedulerEventBufferOverflows: 0,
    arpeggiatorActiveNoteExhaustions: 0,
    effectIdCollisions: 0,
    unsupportedEffectAdditions: 0,
    unmappedSetParamCalls: 0,
    captureConsumerRefusals: 0,
    captureBlocksDropped: 0,
    captureInputUnderruns: 0,
    inputLatencyFrames: 0,
    sampleRate: 48_000,
    outputBufferFrames: 0,
    outputPathFrames: 0,
    outputStreamFault: null,
    events: [],
    ...facts,
});

describe('describeEngineIndicator', () => {
    it.each([
        ['suspended', false, 'Audio ready', 'muted', 'It starts when you press Play.'],
        ['suspended', true, 'Audio suspended', 'warning', 'Press Stop, then Play, to start the sound again.'],
        ['running', false, 'Audio running', 'success', null],
        ['interrupted', false, 'Audio interrupted', 'muted', null],
        ['closed', false, 'Audio stopped', 'danger', 'Save your project, then reload the page.'],
    ] as const)(
        'describes a %s Web Audio context, transport playing %s, as "%s"',
        (state, isPlaying, word, tone, help) => {
            const indicator = describeEngineIndicator({
                nativeStatus: { audibleCarrier: false, diagnostics: null },
                engineInfo: webAudio(state),
                diagnosticsSummary: '',
                isPlaying,
            });

            expect(indicator).toEqual({ word, tone, help, title: `Engine: Web Audio ${state}` });
        }
    );

    it.each([
        ['has published no reading', null, 'Audio starting', 'muted', null],
        ['is running', nativeDiagnostics({}), 'Audio running', 'success', null],
        [
            'has stopped',
            nativeDiagnostics({ running: false }),
            'Audio stopped',
            'danger',
            "Sourdaw plays through your system's default output. Check it in your sound settings.",
        ],
        [
            'reports an output stream fault',
            nativeDiagnostics({ outputStreamFault: 'deviceNotAvailable' }),
            'Audio fault',
            'warning',
            "The audio output reported a fault. Sourdaw plays through your system's default output. Check it in your sound settings.",
        ],
    ] as const)('speaks for the audible native engine when it %s', (_situation, diagnostics, word, tone, help) => {
        const indicator = describeEngineIndicator({
            nativeStatus: { audibleCarrier: true, diagnostics },
            // A healthy Web Audio context must not stand in for the engine a person hears.
            engineInfo: webAudio('running'),
            diagnosticsSummary: '',
            isPlaying: false,
        });

        expect(indicator.word).toBe(word);
        expect(indicator.tone).toBe(tone);
        expect(indicator.help).toBe(help);
        expect(indicator.title).toMatch(/^Engine: native/);
    });
});
