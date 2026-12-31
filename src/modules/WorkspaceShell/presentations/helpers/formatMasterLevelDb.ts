import { formatMeterDb, gainToDb } from '#/utils/audioLevelLaw';

/**
 * The level of a linear master peak in dB, without its unit. A NaN sample reads as silence. Both bars
 * write a true minus sign.
 */
export function formatMasterLevelDb(level: number): string {
    const db = Number.isNaN(level) ? Number.NEGATIVE_INFINITY : gainToDb(level);
    return formatMeterDb(db).replace('-', '−');
}
