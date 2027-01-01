import { type MarkerSectionSnapshot, type ScratchPadSectionSnapshot } from './arrangementClipSnapshots';

export type ArrangementScratchPadAppAction =
    | {
          /** Inverse of `clearScratchPad` / `commitScratchPad`. Both discard authored
           *  state — the pad's sections, or the arrangement's existing marker sections —
           *  and neither is replayable, so both collections are carried and guarded. */
          type: 'restoreScratchPadState';
          payload: {
              expectedSections: readonly ScratchPadSectionSnapshot[];
              replacementSections: readonly ScratchPadSectionSnapshot[];
              expectedMarkerSections: readonly MarkerSectionSnapshot[];
              replacementMarkerSections: readonly MarkerSectionSnapshot[];
          };
      }
    | {
          type: 'commitScratchPad';
          payload?: {
              expectedSections?: readonly ScratchPadSectionSnapshot[];
              expectedMarkerSections?: readonly MarkerSectionSnapshot[];
          };
      }
    | {
          type: 'clearScratchPad';
          payload?: { expectedSections?: readonly ScratchPadSectionSnapshot[] };
      }
    | {
          type: 'removeScratchPadSection';
          payload: { sectionId: string; expectedSections?: readonly ScratchPadSectionSnapshot[] };
      }
    | {
          type: 'renameScratchPadSection';
          payload: { sectionId: string; name: string; expectedSections?: readonly ScratchPadSectionSnapshot[] };
      }
    | {
          type: 'reorderScratchPadSection';
          payload: {
              sectionId: string;
              direction: 'left' | 'right';
              expectedSections?: readonly ScratchPadSectionSnapshot[];
          };
      }
    | {
          type: 'setScratchPadSectionColor';
          payload: { sectionId: string; color: string; expectedSections?: readonly ScratchPadSectionSnapshot[] };
      };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        arrangementScratchPad: ArrangementScratchPadAppAction;
    }
}
