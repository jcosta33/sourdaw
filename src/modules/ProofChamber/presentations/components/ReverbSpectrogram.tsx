import { type ReactElement, useEffect, useRef } from 'react';

export const ReverbSpectrogram = ({ decay, damping }: { decay: number; damping: number }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const stateRef = useRef({
        raf: 0,
        transients: [] as { age: number; energy: number }[],
        ticksSinceLast: 0,
    });
    const decayRef = useRef(decay);
    const dampingRef = useRef(damping);
    useEffect(() => {
        decayRef.current = decay;
        dampingRef.current = damping;
    }, [decay, damping]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        const width = canvas.width;
        const height = canvas.height;
        const state = stateRef.current;

        ctx.fillStyle = 'rgb(3,3,5)';
        ctx.fillRect(0, 0, width, height);

        const draw = (): void => {
            const currentDecay = decayRef.current;
            const currentDamping = dampingRef.current;

            const imageData = ctx.getImageData(1, 0, width - 1, height);
            ctx.putImageData(imageData, 0, 0);

            for (let index = state.transients.length - 1; index >= 0; index -= 1) {
                const transient = state.transients[index];
                if (!transient) {
                    continue;
                }
                transient.age += 1;
                if (transient.age > 200 + currentDecay * 400) {
                    state.transients.splice(index, 1);
                }
            }

            state.ticksSinceLast += 1;
            if (state.ticksSinceLast > 70 + Math.random() * 80) {
                state.ticksSinceLast = 0;
                state.transients.push({ age: 0, energy: 0.6 + Math.random() * 0.4 });
            }

            for (let y = 0; y < height; y += 1) {
                const frequencyNorm = 1 - y / height;
                let total = 0;

                for (const transient of state.transients) {
                    const frequencyDecay = 1 + currentDamping * frequencyNorm * 4;
                    const decayRate = 0.006 * (1 - currentDecay * 0.94) * frequencyDecay;
                    total += transient.energy * Math.exp(-transient.age * decayRate);
                }

                total += Math.random() * 0.02;
                total = Math.min(1, total);

                const red = Math.floor(total * 40 + total * total * 80);
                const green = Math.floor(total * 100 + total * total * 100);
                const blue = Math.floor(total * 140 + total * total * 80);
                ctx.fillStyle = `rgb(${red},${green},${blue})`;
                ctx.fillRect(width - 1, y, 1, 1);
            }

            state.raf = requestAnimationFrame(draw);
        };

        state.raf = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(state.raf);
    }, []);

    return (
        <canvas
            ref={canvasRef}
            width={720}
            height={260}
            className="absolute inset-0 size-full rounded-b-[inherit]"
            style={{ imageRendering: 'pixelated' }}
        />
    );
};
