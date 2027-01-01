import { type ReactElement } from 'react';

import { LOGO_LOAF, LOGO_PIECES, logoPieceBox } from '#/components/daw/sourdawLogoPieces';

/**
 * Animated Sourdaw logo — the real bread icon split into layers.
 *
 * The loaf is the original raster artwork (pixel-perfect).
 * The surrounding bars and dots are individual raster pieces
 * that pop in, float away, and fade out like sound particles.
 *
 * All images are pre-extracted from the 480×480 icon. The original canvas is
 * 480×480; all positions are in that coordinate space.
 */

type SourdawLogoProps = {
    className?: string;
    /** Show static (no animation) */
    paused?: boolean;
};

/** One float-and-fade rule per piece, rising or sinking by the side of the loaf it sits on. */
const buildFloatKeyframes = (): string =>
    LOGO_PIECES.map((param, index) => {
        const dist = param.dir === 'up' ? -20 : 20;
        return `
@keyframes sdl-p${index} {
  0% { opacity: 0; transform: translateY(0) scale(0.4); }
  12% { opacity: 1; transform: translateY(0) scale(1); }
  65% { opacity: 0.8; transform: translateY(${dist * 0.6}px) scale(0.95); }
  100% { opacity: 0; transform: translateY(${dist}px) scale(0.5); }
}`;
    }).join('\n');

export const SourdawLogo = ({ className, paused }: SourdawLogoProps): ReactElement => {
    let styleBlock = '';
    if (!paused) {
        styleBlock = buildFloatKeyframes();
    }

    return (
        <div
            className={className}
            style={{ position: 'relative', aspectRatio: 1 }}
            role="img"
            aria-label="Sourdaw logo"
        >
            {!paused ? <style>{styleBlock}</style> : null}
            <img
                src={LOGO_LOAF.src}
                alt=""
                draggable={false}
                style={{ ...logoPieceBox(LOGO_LOAF), imageRendering: 'auto' }}
            />
            {LOGO_PIECES.map((param, index) => (
                <img
                    key={param.src}
                    src={param.src}
                    alt=""
                    draggable={false}
                    style={{
                        ...logoPieceBox(param),
                        imageRendering: 'auto',
                        ...(paused
                            ? { opacity: 1 }
                            : {
                                  opacity: 0,
                                  animation: `sdl-p${index} ${param.duration}s ease-in-out ${param.delay}s infinite`,
                              }),
                    }}
                />
            ))}
        </div>
    );
};
