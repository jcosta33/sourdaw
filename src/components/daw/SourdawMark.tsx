import { Fragment } from 'react';

import { cn } from '#/utils/Styles/cn';

import { LOGO_LOAF, LOGO_PIECES, logoPieceBox } from './sourdawLogoPieces';

/** The still Sourdaw mark. The raster particles are too pale for a light ground, so there they are inked. */
export const SourdawMark = ({ className }: { className?: string }) => (
    <div role="img" aria-label="Sourdaw logo" className={cn('relative aspect-square shrink-0', className)}>
        <img src={LOGO_LOAF.src} alt="" draggable={false} style={logoPieceBox(LOGO_LOAF)} />
        {LOGO_PIECES.map((piece) => (
            <Fragment key={piece.src}>
                <img
                    src={piece.src}
                    alt=""
                    draggable={false}
                    className="forced-colors:hidden [:root.light_&]:hidden"
                    style={logoPieceBox(piece)}
                />
                <span
                    aria-hidden
                    className={cn(
                        'hidden forced-color-adjust-none [:root.light_&]:block forced-colors:block forced-colors:bg-[CanvasText]',
                        piece.dot ? 'bg-logo-dot' : 'bg-logo-bar'
                    )}
                    style={{
                        ...logoPieceBox(piece),
                        maskImage: `url(${piece.src})`,
                        maskSize: '100% 100%',
                    }}
                />
            </Fragment>
        ))}
    </div>
);
