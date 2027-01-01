/**
 * When the master display draws. It follows what comes out of the master, so live notes and tails
 * after a stop move it too. Silent, it reads the level and nothing else.
 */

import { logger } from '#/infra/logger/appLogger';
import { dbToGain, METER_FLOOR_DB } from '#/utils/audioLevelLaw';

import { type MasterDisplaySource, type MasterSpectrum } from './masterDisplaySource';
import { createMasterDisplayStand, type MasterDisplayStand } from './masterDisplayStand';
import { createMasterMixGate } from './masterMixGate';
import { createMasterSpectrumRun } from './masterSpectrumRun';

export type MasterDisplayEffects = MasterDisplaySource & {
    /** `null` draws the display at rest. */
    paint: (spectrum: MasterSpectrum | null) => void;
    clear: () => void;
};

export type MasterDisplayViewer = {
    isSelected: boolean;
    prefersReducedMotion: boolean;
    isHidden: boolean;
};

/** A level under the bottom of every meter counts as silence. */
const SILENT_LEVEL = dbToGain(METER_FLOOR_DB);
/** Just under 1/30 s, so that two frames of a 60 Hz screen are not missed by rounding. */
const QUIET_INTERVAL_MS = 1000 / 30 - 1;

export type MasterDisplayFrames = {
    step: (frameTime: DOMHighResTimeStamp, viewer: MasterDisplayViewer) => void;
    /**
     * For a change of what is drawn: at once while at rest, else with the next
     * frame. While hidden, record the pending redraw without painting.
     */
    redraw: (isHidden?: boolean) => void;
};

function readSpectrum(effects: MasterDisplayEffects): MasterSpectrum | null {
    try {
        return effects.readSpectrum();
    } catch (error) {
        // A refusal ends the reading until the next silence, so this never repeats frame by frame.
        logger.error(new Error('Master spectrum read failed', { cause: error }));
        return null;
    }
}

function redrawDisplay(stand: MasterDisplayStand, isHidden: boolean): void {
    if (isHidden) {
        stand.markStale();
        return;
    }
    stand.redraw();
}

export function createMasterDisplayFrames(effects: MasterDisplayEffects): MasterDisplayFrames {
    let isAwake = false;
    let isRefused = false;
    const gate = createMasterMixGate(effects.isSpectrumWholeMix);
    const run = createMasterSpectrumRun();
    const stand = createMasterDisplayStand(() => {
        if (run.isBlank() || gate.isWithheld()) {
            effects.clear();
        } else {
            effects.paint(null);
        }
    });

    const sleep = (): void => {
        isAwake = false;
        run.endWait();
        stand.settle();
    };

    const drawSpectrum = (frameTime: number, isSounding: boolean): void => {
        const spectrum = readSpectrum(effects);
        if (spectrum === null) {
            isRefused = true;
            sleep();
            return;
        }

        const reading = run.take(spectrum, frameTime, isSounding);
        if (reading === 'over') {
            stand.markStale();
            sleep();
            return;
        }

        // Asked again after the read, which is what finds out that the native tracks cannot be taken in.
        if (reading === 'blank' || !effects.isSpectrumWholeMix()) {
            effects.clear();
        } else {
            effects.paint(spectrum);
        }
        stand.drew(frameTime);
    };

    /** Clears the bars the moment the mix is partial and says whether they are still withheld. */
    const withholdsBars = (frameTime: number): boolean => {
        const mix = gate.check(frameTime);
        if (mix === 'left') {
            isAwake = false;
            isRefused = false;
            run.forget();
            stand.forget();
            effects.clear();
        } else if (mix === 'returned') {
            stand.markStale();
        }
        return mix === 'left' || mix === 'withheld';
    };

    return {
        step: (frameTime, { isSelected, prefersReducedMotion, isHidden }) => {
            if (isHidden || withholdsBars(frameTime)) {
                return;
            }

            const level = effects.readLevel(frameTime);
            const isSounding = level !== null && level > SILENT_LEVEL;
            if (isSounding) {
                isAwake = !isRefused;
                run.hearSound();
            } else {
                isRefused = false;
            }

            if (level === null || !isAwake) {
                sleep();
                return;
            }

            // With reduced motion the quiet display stands still.
            if (prefersReducedMotion && !isSelected) {
                stand.settle();
                isAwake = isSounding;
                return;
            }

            if (!stand.isStale() && !isSelected && frameTime - stand.drawnAt() < QUIET_INTERVAL_MS) {
                return;
            }
            drawSpectrum(frameTime, isSounding);
        },
        redraw: (isHidden = false) => redrawDisplay(stand, isHidden),
    };
}
