import { runAllEffects } from '#/utils/runEffects';

import { createLoopStationOverdubPreview } from './createLoopStationOverdubPreview';

type Preview = ReturnType<typeof createLoopStationOverdubPreview>;

export function ownLoopStationPlaybackPreviews() {
    let active: Preview | undefined;
    const retiring = new Map<AudioBufferSourceNode, Preview>();

    function open(input: Parameters<typeof createLoopStationOverdubPreview>[0]) {
        let owner: Preview | undefined = createLoopStationOverdubPreview(input);
        active = owner;
        return {
            prepare: owner.prepare,
            finish: owner.finish,
            dispose: () => {
                const exact = owner;
                owner = undefined;
                if (active === exact) {
                    active = undefined;
                }
                exact?.dispose();
            },
        };
    }

    function releaseOnEnd(source: AudioBufferSourceNode): void {
        if (active) {
            retiring.set(source, active);
            active = undefined;
        }
    }

    function ended(source: AudioBufferSourceNode): void {
        const owner = retiring.get(source);
        retiring.delete(source);
        owner?.dispose();
    }

    function stop(): void {
        const owners = [active, ...retiring.values()];
        active = undefined;
        retiring.clear();
        runAllEffects(owners.map((owner) => () => owner?.dispose()));
    }

    return {
        open,
        releaseOnEnd,
        ended,
        stop,
        silenceAt: (frame: number) => active?.silenceAt(frame),
        keepSoundingFrom: (frame: number) => active?.keepSoundingFrom(frame),
    };
}
