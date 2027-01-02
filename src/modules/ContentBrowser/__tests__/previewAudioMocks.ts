import { vi } from 'vitest';

const preset = vi.hoisted(() => ({
    render: vi.fn<(typeof import('../useCases/renderPresetPreview'))['renderPresetPreview']>(),
    notify: vi.fn(),
}));
vi.mock('../useCases/renderPresetPreview', () => ({ renderPresetPreview: preset.render }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: preset.notify }));

const webAudio = vi.hoisted(() => {
    type Source = {
        buffer: AudioBuffer | null;
        playbackRate: { value: number };
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
        start: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
        onended: (() => void) | null;
    };
    function buffer(): AudioBuffer {
        const samples = new Float32Array(48_000).fill(0.1);
        return {
            sampleRate: 48_000,
            length: samples.length,
            duration: 1,
            numberOfChannels: 1,
            getChannelData: () => samples,
            copyFromChannel: (destination, _channel, offset = 0) =>
                destination.set(samples.subarray(offset, offset + destination.length)),
            copyToChannel: (source, _channel, offset = 0) => samples.set(source, offset),
        };
    }
    function nodes() {
        const gain = {
            gain: {
                value: 1,
                setValueAtTime: vi.fn(),
                setTargetAtTime: vi.fn(),
                cancelScheduledValues: vi.fn(),
                exponentialRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        };
        const sources: Source[] = [];
        const makeSource = () => {
            const source: Source = {
                buffer: null,
                playbackRate: { value: 1 },
                connect: vi.fn(),
                disconnect: vi.fn(),
                start: vi.fn(),
                stop: vi.fn(),
                onended: null,
            };
            sources.push(source);
            return source;
        };
        const source = makeSource();
        const oscillator: {
            frequency: { value: number };
            type: string;
            connect: ReturnType<typeof vi.fn>;
            disconnect: ReturnType<typeof vi.fn>;
            start: ReturnType<typeof vi.fn>;
            stop: ReturnType<typeof vi.fn>;
            onended: (() => void) | null;
        } = {
            frequency: { value: 440 },
            type: 'sine',
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
            onended: null,
        };
        const createBufferSource = vi.fn(() => makeSource()).mockImplementationOnce(() => source);
        return { gain, sources, source, oscillator, createBufferSource };
    }
    let current = nodes();
    const silentNode = () => ({ connect: vi.fn(), disconnect: vi.fn(), fftSize: 256, smoothingTimeConstant: 0.8 });
    const ctx = {
        state: 'running',
        sampleRate: 48_000,
        currentTime: 0,
        destination: { maxChannelCount: 2, channelCount: 2, channelInterpretation: 'speakers' },
        createAnalyser: silentNode,
        createChannelSplitter: silentNode,
        createChannelMerger: silentNode,
        resume: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        createBufferSource: current.createBufferSource,
        createOscillator: vi.fn(() => current.oscillator),
        createGain: vi.fn(() => current.gain),
        decodeAudioData: vi.fn<(bytes: ArrayBuffer) => Promise<AudioBuffer>>().mockImplementation(async () => buffer()),
    };
    let constructions = 0;
    vi.stubGlobal(
        'AudioContext',
        vi.fn(function () {
            constructions++;
            return ctx;
        })
    );
    return {
        ctx,
        buffer,
        constructions: () => constructions,
        freshNodes: () => {
            current = nodes();
            ctx.state = 'running';
            ctx.currentTime = 0;
            ctx.resume = vi.fn().mockResolvedValue(undefined);
            ctx.close = vi.fn().mockResolvedValue(undefined);
            ctx.decodeAudioData = vi
                .fn<(bytes: ArrayBuffer) => Promise<AudioBuffer>>()
                .mockImplementation(async () => buffer());
            ctx.createBufferSource = current.createBufferSource;
            ctx.createOscillator = vi.fn(() => current.oscillator);
            ctx.createGain = vi.fn(() => current.gain);
            return { ctx, ...current };
        },
    };
});

export { preset, webAudio };
