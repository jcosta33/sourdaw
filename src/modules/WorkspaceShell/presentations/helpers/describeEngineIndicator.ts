import { type getEngineState, type readNativeEngineStatus } from '#/modules/AudioEngine/useCases';

type DescribeEngineIndicatorInput = {
    nativeStatus: ReturnType<typeof readNativeEngineStatus>;
    engineInfo: ReturnType<typeof getEngineState>;
    diagnosticsSummary: string;
    /** Whether the transport is rolling: a Play press resumes a suspended context only from a stop. */
    isPlaying: boolean;
};

export type EngineTone = 'muted' | 'success' | 'warning' | 'danger';

type EngineIndicator = {
    tone: EngineTone;
    /** The words the status bar shows. */
    word: string;
    title: string;
    /** What the Audio status card tells a person to do, or `null` when there is nothing to do. */
    help: string | null;
};

// The native engine opens the system's default output and offers no way to choose another.
const SYSTEM_OUTPUT_HELP = "Sourdaw plays through your system's default output. Check it in your sound settings.";
const OUTPUT_FAULT_HELP = `The audio output reported a fault. ${SYSTEM_OUTPUT_HELP}`;
// A closed context has no output to switch, so only a fresh page brings audio back.
const RELOAD_HELP = 'Save your project, then reload the page.';
const PLAY_HELP = 'It starts when you press Play.';
const RESTART_HELP = 'Press Stop, then Play, to start the sound again.';

/**
 * The engine lamp's tone, the word beside it and the tooltip, named for the engine they describe.
 *
 * The indicator answers "is the engine I am hearing healthy", so its source follows
 * the audible carrier: while the native session is what a musician hears, its
 * running state and output-stream fault decide the tone and word, and Web Audio's
 * context state is named in the tooltip but never substituted for them (#3706).
 * `warning` keeps a running engine visible as degraded; a carrier that stopped
 * rendering is `danger`, and a carrier with no diagnostics reading yet is
 * `muted` — no reading is not a failure.
 */
export function describeEngineIndicator({
    nativeStatus,
    engineInfo,
    diagnosticsSummary,
    isPlaying,
}: DescribeEngineIndicatorInput): EngineIndicator {
    const webAudioSuffix = ` · Web Audio: ${engineInfo.state}`;
    if (nativeStatus.audibleCarrier) {
        const diagnostics = nativeStatus.diagnostics;
        if (!diagnostics) {
            return {
                tone: 'muted',
                word: 'Audio starting',
                title: `Engine: native (no reading yet)${webAudioSuffix}${diagnosticsSummary}`,
                help: null,
            };
        }
        if (!diagnostics.running) {
            return {
                tone: 'danger',
                word: 'Audio stopped',
                title: `Engine: native stopped${webAudioSuffix}${diagnosticsSummary}`,
                help: SYSTEM_OUTPUT_HELP,
            };
        }
        if (diagnostics.outputStreamFault) {
            return {
                tone: 'warning',
                word: 'Audio fault',
                title: `Engine: native running · native output stream fault: ${diagnostics.outputStreamFault}${webAudioSuffix}${diagnosticsSummary}`,
                help: OUTPUT_FAULT_HELP,
            };
        }
        return {
            tone: 'success',
            word: 'Audio running',
            title: `Engine: native running${webAudioSuffix}${diagnosticsSummary}`,
            help: null,
        };
    }
    const title = `Engine: Web Audio ${engineInfo.state}${diagnosticsSummary}`;
    if (engineInfo.state === 'running') {
        return { tone: 'success', word: 'Audio running', title, help: null };
    }
    // A closed context is what fallback mode reports too: nothing renders, as with a stopped native engine.
    if (engineInfo.state === 'closed') {
        return { tone: 'danger', word: 'Audio stopped', title, help: RELOAD_HELP };
    }
    if (engineInfo.state === 'suspended' && isPlaying) {
        return { tone: 'warning', word: 'Audio suspended', title, help: RESTART_HELP };
    }
    // A browser holds a context suspended until a gesture, so at rest this is not a fault.
    if (engineInfo.state === 'suspended') {
        return { tone: 'muted', word: 'Audio ready', title, help: PLAY_HELP };
    }
    return { tone: 'muted', word: `Audio ${engineInfo.state}`, title, help: null };
}
