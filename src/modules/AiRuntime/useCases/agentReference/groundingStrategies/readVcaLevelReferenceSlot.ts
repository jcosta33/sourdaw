import { kindNounFitsVcaGroup } from './kindNounFitsVcaGroup';

type ReferenceSlot = { start: number; end: number };

type ReferencedIntent = {
    actionType: string;
    referenceSlot?: ReferenceSlot;
    referenceKindNoun?: string;
};

/**
 * Where a VCA level intent names its group, when it names one and any kind noun written before that
 * reference fits a VCA group ("set vca Drums to -6 dB", never "set the bus Drums to -6 dB").
 */
export function readVcaLevelReferenceSlot(intent: ReferencedIntent | null): ReferenceSlot | undefined {
    if (intent?.actionType !== 'setVcaGain' || !intent.referenceSlot) {
        return undefined;
    }
    if (intent.referenceKindNoun !== undefined && !kindNounFitsVcaGroup(intent.referenceKindNoun)) {
        return undefined;
    }
    return intent.referenceSlot;
}
