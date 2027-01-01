import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// tailwind-merge only knows Tailwind's own names, so the names tokens.css adds are listed here.
// The token sizes set no line height, so they get their own group: in the stock `font-size` group a
// later size would also drop an earlier `leading-*`. A token size that replaces a stock size also
// removes that size's line height, as an arbitrary size does.
const mergeClasses = extendTailwindMerge<'token-font-size'>({
    extend: {
        theme: {
            animate: ['pulse-slow', 'shimmer'],
            ease: ['press', 'release', 'panel', 'snap'],
            radius: ['micro', 'round'],
            shadow: [
                'elevation-flush',
                'elevation-raised',
                'elevation-inset',
                'elevation-floating',
                'elevation-modal',
                'lifted',
                'timeline-header',
                'sheet-menu',
                'sheet-dialog',
                'sheet-tooltip',
                'recess',
                'seam',
                'screen',
                'fader-slot',
                'fader-cap',
                'slider-cap',
                'knob-cap',
                'picture',
                'automation-label',
            ],
            spacing: ['track-height', 'transport-height', 'dock-tab-row', 'sidebar-width', 'inspector-width'],
        },
        classGroups: {
            'token-font-size': [
                {
                    text: [
                        'nano',
                        'micro',
                        'caption',
                        'dense',
                        'compact',
                        'metadata',
                        'label',
                        'value',
                        'body',
                        'heading',
                    ],
                },
            ],
        },
        conflictingClassGroups: {
            'font-size': ['token-font-size'],
            'token-font-size': ['font-size'],
        },
    },
});

export const cn = (...inputs: ClassValue[]) => mergeClasses(clsx(inputs));
