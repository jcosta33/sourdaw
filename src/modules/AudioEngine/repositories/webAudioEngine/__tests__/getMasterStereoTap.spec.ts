import { describe, expect, it } from 'vitest';

import { asBaseAudioContext, createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';

import { getMasterStereoTap } from '../getMasterStereoTap';

function makeContext() {
    const context = createMockAudioContext();
    const gains: Array<ReturnType<typeof createMockAudioNode<'gain'>>> = [];
    const analysers: Array<ReturnType<typeof createMockAudioNode<'analyser'>>> = [];
    const splitters: Array<ReturnType<typeof createMockAudioNode<'channel-splitter'>>> = [];
    context.createGain.mockImplementation(() => {
        const node = createMockAudioNode('gain');
        gains.push(node);
        return node;
    });
    context.createAnalyser.mockImplementation(() => {
        const node = createMockAudioNode('analyser');
        analysers.push(node);
        return node;
    });
    context.createChannelSplitter.mockImplementation(() => {
        const node = createMockAudioNode('channel-splitter');
        splitters.push(node);
        return node;
    });
    return { context, gains, analysers, splitters };
}

describe('getMasterStereoTap', () => {
    it('reads each side of a two-channel copy of the source through a silent sink', () => {
        const { context, gains, analysers, splitters } = makeContext();
        const source = createMockAudioNode('analyser');

        const tap = getMasterStereoTap(asBaseAudioContext(context), source);

        const [input, sink] = gains;
        const [splitter] = splitters;
        expect([tap.left, tap.right]).toEqual(analysers);
        expect(tap.left).not.toBe(tap.right);
        expect(tap.left.fftSize).toBe(2048);
        expect(tap.right.fftSize).toBe(2048);
        expect(input?.channelCount).toBe(2);
        expect(input?.channelCountMode).toBe('explicit');
        expect(input?.channelInterpretation).toBe('speakers');
        expect(context.createChannelSplitter).toHaveBeenCalledExactlyOnceWith(2);
        expect(source.connectedTo).toEqual([input]);
        expect(input?.connectedTo).toEqual([splitter]);
        expect(splitter?.connect).toHaveBeenNthCalledWith(1, tap.left, 0);
        expect(splitter?.connect).toHaveBeenNthCalledWith(2, tap.right, 1);
        expect(analysers[0]?.connectedTo).toEqual([sink]);
        expect(analysers[1]?.connectedTo).toEqual([sink]);
        expect(sink?.gain.value).toBe(0);
        expect(sink?.connectedTo).toHaveLength(1);
        expect(sink?.connectedTo[0]).toBe(context.destination);
    });

    it('builds one tap per source and reuses it', () => {
        const { context } = makeContext();
        const master = createMockAudioNode('analyser');
        const analysisBus = createMockAudioNode('gain');

        const first = getMasterStereoTap(asBaseAudioContext(context), master);
        const again = getMasterStereoTap(asBaseAudioContext(context), master);
        const other = getMasterStereoTap(asBaseAudioContext(context), analysisBus);

        expect(again).toBe(first);
        expect(other).not.toBe(first);
        expect(master.connectedTo).toHaveLength(1);
        expect(analysisBus.connectedTo).toHaveLength(1);
    });
});
