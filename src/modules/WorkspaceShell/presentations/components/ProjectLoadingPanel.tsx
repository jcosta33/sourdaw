import { useEffect, useState } from 'react';

import { DawSegmentBar } from '#/components/daw/DawSegmentBar';
import { SourdawMark } from '#/components/daw/SourdawMark';
import { cn } from '#/utils/Styles/cn';

const LOADING_QUIPS = [
    'Preheating the oven…',
    'Feeding the starter…',
    'Kneading the dough…',
    'Letting it rise…',
    'Proofing the mix…',
    'Scoring the loaf…',
    'Warming up the crust…',
    'Folding in the layers…',
    'Checking the gluten structure…',
    'Dusting with flour…',
    'Shaping the boule…',
    'Adjusting oven spring…',
    'Activating the yeast…',
    'Adding a pinch of reverb…',
    'Measuring the hydration…',
    'Building the crumb…',
    'Almost golden brown…',
    'The aroma is incredible…',
];

const QUIP_ROTATION_MS = 2500;
const NAME = 'line-clamp-2 max-w-full text-heading leading-[30px] text-text-primary wrap-anywhere';

type ProjectLoadingPanelProps = {
    /** The project being opened; empty when it has no name yet. */
    projectName: string;
    /** Says that the named project is being prepared; without it the name stands alone. */
    preparing?: boolean;
};

export const ProjectLoadingPanel = ({ projectName, preparing = false }: ProjectLoadingPanelProps) => {
    const [quipIndex, setQuipIndex] = useState(() => Math.floor(Math.random() * LOADING_QUIPS.length));

    useEffect(() => {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return undefined;
        }
        const rotation = setInterval(() => {
            setQuipIndex((previous) => (previous + 1) % LOADING_QUIPS.length);
        }, QUIP_ROTATION_MS);
        return () => clearInterval(rotation);
    }, []);

    const showsPreparing = preparing && projectName !== '';
    const title = projectName === '' ? 'Setting up your session…' : projectName;

    return (
        <>
            <SourdawMark className="size-28" />
            {showsPreparing ? <p className="mt-5 text-[13px] text-text-tertiary">Preparing</p> : null}
            <h1 className={cn(NAME, showsPreparing ? 'mt-0.5' : 'mt-[18px]')}>{title}</h1>
            <DawSegmentBar className="mt-[22px]" />
            <p aria-hidden className="mt-3.5 text-xs leading-[15px] text-text-tertiary">
                {LOADING_QUIPS[quipIndex]}
            </p>
        </>
    );
};
