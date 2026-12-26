/** The cap's height; its centre travels from half of it below the top to half of it above the bottom. */
export const FADER_CAP_HEIGHT = 20;

type FaderBox = Pick<DOMRect, 'top' | 'height'>;

/** Where the cap's centre is drawn for a volume from 0 to 1. */
export function capCentreAt(box: FaderBox, volume: number): number {
    return box.top + FADER_CAP_HEIGHT / 2 + (1 - volume) * (box.height - FADER_CAP_HEIGHT);
}

/** The volume that puts the cap's centre at `centreY`, held to the travel. */
export function volumeAtCentre(box: FaderBox, centreY: number): number {
    const fromTop = (centreY - box.top - FADER_CAP_HEIGHT / 2) / (box.height - FADER_CAP_HEIGHT);
    return 1 - Math.max(0, Math.min(1, fromTop));
}
