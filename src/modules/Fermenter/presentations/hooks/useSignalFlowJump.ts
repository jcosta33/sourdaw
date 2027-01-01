/**
 * Opens what a Signal Flow stage is set by, and leaves keyboard focus on the key of what opened: the tab, or
 * the effect's key in the Effects chain, which only exists once the tab has been drawn.
 */
import { useLayoutEffect, useState } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';

import { type FermenterEffect } from '../../models/FermenterEffectChain';
import { type SignalFlowDestination } from '../components/signalFlowStages';

/** An effect opened from the flow, for the device and patch it was opened on. */
type OpenedEffect = { owner: string; effect: FermenterEffect };

const CHOSEN_EFFECT_KEY = '[role="group"][aria-label="Effect chain"] [aria-pressed="true"]';

export function useSignalFlowJump(
    owner: string,
    setSection: (section: SignalFlowDestination['section']) => void,
    tabIdPrefix: string,
    panelId: string
) {
    const [opened, setOpened] = useState<OpenedEffect | null>(null);
    if (opened && opened.owner !== owner) {
        setOpened(null);
    }

    useLayoutEffect(() => {
        if (opened) {
            document.getElementById(panelId)?.querySelector<HTMLElement>(CHOSEN_EFFECT_KEY)?.focus();
        }
    }, [opened, panelId]);

    function openDestination(destination: SignalFlowDestination): void {
        setSection(destination.section);
        if (destination.section === 'fx') {
            setOpened({ owner, effect: destination.effect });
            return;
        }
        document.getElementById(getDawTabId(tabIdPrefix, destination.section))?.focus();
    }

    return {
        /** The effect the Effects tab opens on, where the flow asked for one. */
        initialEffect: opened?.owner === owner ? opened.effect : undefined,
        openDestination,
        /** Opening a tab by its own key opens it as it always does. */
        forgetEffect: (): void => setOpened(null),
    };
}
