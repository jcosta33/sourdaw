export type SetlistItemActionSnapshot = {
    readonly id: string;
    readonly name: string;
    readonly projectPath: string | null;
    readonly bpm: number | null;
    readonly timeSignature: { readonly numerator: number; readonly denominator: number } | null;
    readonly estimatedDuration: number;
    readonly notes: string;
    readonly programChange: { readonly channel: number; readonly program: number } | null;
    readonly color: string;
    readonly autoStop: boolean;
    readonly gapSeconds: number;
    readonly markers: readonly { readonly beatOffset: number; readonly name: string }[];
};

export type SetlistDocumentActionSnapshot = {
    readonly name: string;
    readonly items: readonly SetlistItemActionSnapshot[];
    readonly autoAdvance: boolean;
    readonly countInBars: number;
};

export type SetlistAppAction =
    | { type: 'nextSetlistItem'; payload?: undefined }
    | { type: 'previousSetlistItem'; payload?: undefined }
    | {
          type: 'setSetlist';
          payload: {
              readonly label: string;
              readonly expected: SetlistDocumentActionSnapshot;
              readonly replacement: SetlistDocumentActionSnapshot;
          };
      };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        setlist: SetlistAppAction;
    }
}
