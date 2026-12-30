import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { SourdawLogo } from '../../components/SourdawLogo';

import { LOADING_QUIPS } from './launchShared';

type LaunchLoadingViewProps = {
    loadingName: string;
    quipIndex: number;
};

export const LaunchLoadingView = ({ loadingName, quipIndex }: LaunchLoadingViewProps): ReactElement => (
    <Stack align="center" gap={6} className="animate-in fade-in zoom-in-95 duration-400" key="loading">
        <div className="relative">
            <div
                className="absolute inset-0 rounded-full blur-2xl scale-[2.5] opacity-25"
                style={{ background: 'var(--color-accent-orange)' }}
            />
            <SourdawLogo className="relative h-28 drop-shadow-[0_6px_32px_rgba(217,119,6,0.5)]" />
        </div>
        <Stack gap={2} className="text-center">
            <p className="text-sm font-semibold text-white/80">
                {loadingName ? (
                    <>
                        Preparing{' '}
                        <span className="bg-gradient-to-r from-[var(--color-accent-orange)] to-[var(--color-accent-peach)] bg-clip-text text-transparent">
                            {loadingName}
                        </span>
                    </>
                ) : (
                    'Setting up your session…'
                )}
            </p>
            <p
                key={quipIndex}
                className="text-xs text-white/35 italic animate-in fade-in slide-in-from-bottom-1 duration-300"
            >
                {LOADING_QUIPS[quipIndex]}
            </p>
        </Stack>
        <div className="w-48 h-px rounded-full overflow-hidden bg-white/5">
            <div
                className="ls-shimmer h-full w-1/3 rounded-full"
                style={{
                    background: 'linear-gradient(90deg, transparent, var(--color-accent-orange), transparent)',
                }}
            />
        </div>
        <style>{`@keyframes ls-shimmer { 0%{transform:translateX(-200%)} 100%{transform:translateX(400%)} } @media (prefers-reduced-motion: no-preference) { .ls-shimmer { animation: ls-shimmer 1.6s ease-in-out infinite; } }`}</style>
    </Stack>
);
