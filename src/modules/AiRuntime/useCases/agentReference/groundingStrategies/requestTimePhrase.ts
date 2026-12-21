import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

/** How an action declares the time phrases it consumes: each argument and the kinds of phrase it takes. */
export type TimePhraseBinding = NonNullable<
    NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['timePhrases']
>[number];

/** A kind of time phrase an action can declare. */
export type DeclarableTimePhraseKind = TimePhraseBinding['kinds'][number];

/** How an action declares a figure it consumes that states no time: the arguments it fills and its form. */
export type FigureBinding = NonNullable<
    NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['figures']
>[number];

/**
 * A kind of time phrase a request states. Beyond those an action can declare, `clock-time` is a time in seconds,
 * milliseconds or minutes, and `unresolved-time` a time no figure states ("two bars", "bar five", "the second
 * half"). `repetition` is a count of times ("twice", "3 times"), and `quoted-time` a quoted label standing in a time
 * position ("for "2 bars"", "at "bar 9""). No action can declare any of these, so no action consumes them.
 * `unread-figure` is a figure or number word no time phrase reads ("1:30", "third", "through 16"); only a figure
 * an action declares consumes one.
 */
export type TimePhraseKind =
    DeclarableTimePhraseKind | 'clock-time' | 'unresolved-time' | 'repetition' | 'quoted-time' | 'unread-figure';

/** Where a time phrase sits in the request, as offsets into it. */
export type TimePhraseSpan = { kind: TimePhraseKind; start: number; end: number };

/** A time phrase the request states, with its text as the request writes it. */
export type RequestTimePhrase = TimePhraseSpan & { text: string };

export const TIME_PHRASE_LABELS: Readonly<Record<TimePhraseKind, string>> = {
    'beat-position': 'a beat position',
    'bar-position': 'a bar position',
    'beat-range': 'a range of beats',
    'bar-range': 'a range of bars',
    'beat-count': 'a count of beats',
    'bar-count': 'a count of bars',
    section: 'a section or marker',
    'clock-time': 'a clock time',
    'unresolved-time': 'a time phrase in words',
    repetition: 'a repetition count',
    'quoted-time': 'a quoted time',
    'unread-figure': 'a figure or number word',
};
