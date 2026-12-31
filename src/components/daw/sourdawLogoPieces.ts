/** The Sourdaw mark as separate raster pieces, positioned on the 480×480 canvas of the icon. */

type LogoRect = {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
};

type LogoPiece = LogoRect & {
    readonly src: string;
    /** A round particle, in the second of the mark's two colours. The others are its sound bars. */
    readonly dot?: true;
    /** Which way the particle floats when the mark is animated. */
    readonly dir: 'up' | 'down';
    /** Stagger delay (seconds) */
    readonly delay: number;
    /** Animation cycle duration (seconds) */
    readonly duration: number;
};

const CANVAS_SIZE = 480;

export const LOGO_LOAF = { src: '/logo-parts/loaf.png', x: 66, y: 176, w: 345, h: 164 };

/** A piece's place as percentages, so the mark scales with its box. */
export const logoPieceBox = ({ x, y, w, h }: LogoRect) => ({
    position: 'absolute' as const,
    left: `${(x / CANVAS_SIZE) * 100}%`,
    top: `${(y / CANVAS_SIZE) * 100}%`,
    width: `${(w / CANVAS_SIZE) * 100}%`,
    height: `${(h / CANVAS_SIZE) * 100}%`,
});

// Ordered ring by ring outward from the centre, for a natural wave when animated.
export const LOGO_PIECES: readonly LogoPiece[] = [
    { src: '/logo-parts/p01.png', x: 228, y: 102, w: 21, h: 48, dir: 'up', delay: 0.0, duration: 3.0 },
    { src: '/logo-parts/p05.png', x: 228, y: 56, w: 21, h: 38, dir: 'up', delay: 0.5, duration: 3.4 },
    { src: '/logo-parts/p16.png', x: 229, y: 24, w: 20, h: 20, dot: true, dir: 'up', delay: 1.0, duration: 3.8 },

    { src: '/logo-parts/p07.png', x: 187, y: 93, w: 21, h: 32, dir: 'up', delay: 0.2, duration: 2.8 },
    { src: '/logo-parts/p12.png', x: 188, y: 134, w: 20, h: 20, dir: 'up', delay: 0.7, duration: 2.6 },
    { src: '/logo-parts/p30.png', x: 188, y: 75, w: 20, h: 10, dir: 'up', delay: 1.2, duration: 3.2 },
    { src: '/logo-parts/p08.png', x: 269, y: 93, w: 20, h: 32, dir: 'up', delay: 0.3, duration: 2.8 },
    { src: '/logo-parts/p11.png', x: 269, y: 134, w: 20, h: 21, dir: 'up', delay: 0.8, duration: 2.6 },
    { src: '/logo-parts/p29.png', x: 269, y: 74, w: 20, h: 12, dir: 'up', delay: 1.3, duration: 3.2 },

    { src: '/logo-parts/p03.png', x: 152, y: 122, w: 20, h: 41, dir: 'up', delay: 0.4, duration: 3.0 },
    { src: '/logo-parts/p19.png', x: 152, y: 78, w: 20, h: 19, dot: true, dir: 'up', delay: 0.9, duration: 3.4 },
    { src: '/logo-parts/p31.png', x: 155, y: 105, w: 17, h: 10, dir: 'up', delay: 1.5, duration: 3.6 },
    { src: '/logo-parts/p04.png', x: 305, y: 123, w: 20, h: 40, dir: 'up', delay: 0.4, duration: 3.0 },
    { src: '/logo-parts/p18.png', x: 305, y: 78, w: 20, h: 20, dot: true, dir: 'up', delay: 1.0, duration: 3.4 },
    { src: '/logo-parts/p32.png', x: 305, y: 105, w: 16, h: 9, dir: 'up', delay: 1.6, duration: 3.6 },

    { src: '/logo-parts/p06.png', x: 112, y: 140, w: 20, h: 38, dir: 'up', delay: 0.6, duration: 3.2 },
    { src: '/logo-parts/p15.png', x: 113, y: 113, w: 20, h: 19, dot: true, dir: 'up', delay: 1.1, duration: 3.6 },
    { src: '/logo-parts/p02.png', x: 344, y: 126, w: 20, h: 52, dir: 'up', delay: 0.7, duration: 3.2 },

    { src: '/logo-parts/p22.png', x: 77, y: 170, w: 20, h: 19, dot: true, dir: 'up', delay: 1.4, duration: 3.8 },
    { src: '/logo-parts/p21.png', x: 380, y: 170, w: 19, h: 19, dot: true, dir: 'up', delay: 1.4, duration: 3.8 },

    { src: '/logo-parts/p00.png', x: 228, y: 364, w: 21, h: 87, dir: 'down', delay: 0.1, duration: 3.2 },

    { src: '/logo-parts/p28.png', x: 188, y: 364, w: 21, h: 12, dir: 'down', delay: 0.3, duration: 2.6 },
    { src: '/logo-parts/p25.png', x: 188, y: 384, w: 20, h: 16, dir: 'down', delay: 0.6, duration: 2.8 },
    { src: '/logo-parts/p26.png', x: 188, y: 409, w: 20, h: 16, dir: 'down', delay: 0.9, duration: 3.0 },
    { src: '/logo-parts/p27.png', x: 268, y: 364, w: 21, h: 12, dir: 'down', delay: 0.3, duration: 2.6 },
    { src: '/logo-parts/p23.png', x: 269, y: 384, w: 20, h: 16, dir: 'down', delay: 0.7, duration: 2.8 },
    { src: '/logo-parts/p24.png', x: 268, y: 408, w: 21, h: 17, dir: 'down', delay: 1.0, duration: 3.0 },

    { src: '/logo-parts/p09.png', x: 152, y: 364, w: 20, h: 28, dir: 'down', delay: 0.5, duration: 2.9 },
    { src: '/logo-parts/p14.png', x: 152, y: 405, w: 20, h: 19, dot: true, dir: 'down', delay: 1.0, duration: 3.3 },
    { src: '/logo-parts/p10.png', x: 305, y: 364, w: 20, h: 28, dir: 'down', delay: 0.5, duration: 2.9 },
    { src: '/logo-parts/p13.png', x: 305, y: 405, w: 20, h: 20, dot: true, dir: 'down', delay: 1.0, duration: 3.3 },

    { src: '/logo-parts/p17.png', x: 113, y: 365, w: 20, h: 19, dot: true, dir: 'down', delay: 1.2, duration: 3.5 },
    { src: '/logo-parts/p20.png', x: 344, y: 365, w: 19, h: 19, dot: true, dir: 'down', delay: 1.2, duration: 3.5 },
];
