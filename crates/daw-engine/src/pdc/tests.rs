use super::{CompensationDelay, MAX_COMPENSATION_FRAMES};

fn ramp(frames: usize) -> Vec<f32> {
    (0..frames).map(|index| index as f32 + 1.0).collect()
}

#[test]
fn a_line_holds_exactly_the_frames_its_capacity_names() {
    let mut delay = CompensationDelay::new(4);
    assert_eq!(delay.capacity(), 4);

    assert!(!delay.set_delay(4));
    assert_eq!(delay.delay(), 4);

    let mut left = ramp(8);
    let mut right = ramp(8);
    delay.process(&mut left, &mut right, 8);

    // Four frames of the fill the line was built with, then the input
    // shifted by exactly four.
    assert_eq!(left, vec![0.0, 0.0, 0.0, 0.0, 1.0, 2.0, 3.0, 4.0]);
    assert_eq!(right, left);
}

#[test]
fn a_delay_past_the_capacity_is_clamped_to_it_and_says_so() {
    let mut delay = CompensationDelay::new(MAX_COMPENSATION_FRAMES);

    assert!(delay.set_delay(MAX_COMPENSATION_FRAMES + 1));
    assert_eq!(delay.delay(), MAX_COMPENSATION_FRAMES);
}

/// The line a bypass reads has to hold what the running device was handed,
/// so feeding it is what makes the switch seamless rather than a replay of
/// whatever passed through the last time the device was bypassed.
#[test]
fn a_fed_line_hands_back_the_frames_it_was_fed_when_it_is_next_read() {
    let mut delay = CompensationDelay::new(4);
    delay.set_delay(4);

    let fed_left = ramp(8);
    let fed_right = ramp(8);
    delay.feed(&fed_left, &fed_right, 8);

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    delay.process(&mut left, &mut right, 4);

    assert_eq!(
        left,
        vec![5.0, 6.0, 7.0, 8.0],
        "the read picks up on the frame after the last one fed"
    );
    assert_eq!(right, left);
    assert_eq!(
        (fed_left, fed_right),
        (ramp(8), ramp(8)),
        "a feed reads nothing back into the block it was handed"
    );
}

/// Feeding is the same walk round the ring processing is, so a feed longer
/// than the ring leaves exactly the last `capacity` frames standing in it.
#[test]
fn a_feed_past_the_ring_leaves_the_last_frames_of_it_to_be_read_back() {
    let mut delay = CompensationDelay::new(4);
    delay.set_delay(4);

    delay.feed(&ramp(12), &ramp(12), 12);

    let mut left = vec![0.0; 4];
    let mut right = vec![0.0; 4];
    delay.process(&mut left, &mut right, 4);

    assert_eq!(
        left,
        vec![9.0, 10.0, 11.0, 12.0],
        "the four frames still in the ring are the four most recently fed"
    );
    assert_eq!(right, left);
}

#[test]
fn a_zero_delay_line_leaves_its_input_untouched() {
    let mut delay = CompensationDelay::new(64);
    let mut left = ramp(4);
    let mut right = ramp(4);

    delay.process(&mut left, &mut right, 4);

    assert_eq!(left, ramp(4));
    assert_eq!(right, ramp(4));
}

#[test]
fn shortening_a_running_delay_jumps_the_read_offset_without_clearing_the_ring() {
    let mut delay = CompensationDelay::new(8);
    delay.set_delay(4);
    let mut left = ramp(8);
    let mut right = ramp(8);
    delay.process(&mut left, &mut right, 8);

    delay.set_delay(2);
    let mut next_left = vec![9.0; 4];
    let mut next_right = vec![9.0; 4];
    delay.process(&mut next_left, &mut next_right, 4);

    // The ring kept running while the delay was four frames, so shortening
    // it to two reads back the material two frames behind the write head —
    // frames 7 and 8 of the first block — rather than silence.
    assert_eq!(next_left, vec![7.0, 8.0, 9.0, 9.0]);
    assert_eq!(next_right, next_left);
}

/// A line holding nothing is still written, so a hold taken up after a
/// spell at zero — and one raised again after that — reads the audio that
/// was passing while it stood at zero, never the era it was in when the
/// hold was last dropped.
#[test]
fn a_line_written_while_it_holds_nothing_never_replays_the_era_it_left() {
    const NOW: f32 = -1.0;
    let mut delay = CompensationDelay::new(8);
    delay.set_delay(4);
    let mut left = ramp(8);
    let mut right = ramp(8);
    delay.process(&mut left, &mut right, 8);

    // At zero the caller feeds rather than processes, so the ring goes on
    // holding what the route actually carries.
    delay.set_delay(0);
    let passing = vec![NOW; 8];
    delay.feed(&passing, &passing, 8);

    delay.set_delay(2);
    let mut short_left = vec![NOW; 2];
    let mut short_right = vec![NOW; 2];
    delay.process(&mut short_left, &mut short_right, 2);

    delay.set_delay(6);
    let mut long_left = vec![NOW; 6];
    let mut long_right = vec![NOW; 6];
    delay.process(&mut long_left, &mut long_right, 6);

    assert_eq!(
        short_left,
        vec![NOW; 2],
        "the hold taken up after the zero span reads what was fed during it"
    );
    assert_eq!(short_right, short_left);
    assert_eq!(
        long_left,
        vec![NOW; 6],
        "and deepening it again reads on, rather than back into the ramp"
    );
    assert_eq!(long_right, long_left);
}

/// The one case a line still owes silence: its device's strip was torn
/// down under it, so nothing wrote the ring while it waited.
///
/// The shape every dry line is in: a ring built at the ceiling, aimed at
/// the figure its device declares, so the region that owes silence is the
/// declared latency rather than the ring.
#[test]
fn restarting_from_silence_clears_the_tail_the_read_head_traverses_and_nothing_else() {
    let mut delay = CompensationDelay::new(8);
    delay.set_delay(8);
    let mut left = ramp(8);
    let mut right = ramp(8);
    delay.process(&mut left, &mut right, 8);

    delay.set_delay(2);
    delay.restart_from_silence();

    // The read head starts two slots from the end and reaches the slots
    // this line's next call writes immediately after, so those two are the
    // whole of what can still hand back stale audio. Clearing the rest is
    // a ceiling-sized memset the audio callback would pay for nothing.
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 0.0, 0.0].as_slice()
    );
    assert_eq!(ring_right, ring_left);
}

/// The far end of the same bound: a line aimed at everything its ring
/// holds. The read head still never reaches the one slot the next call
/// writes first, so even here the fill stops one slot short.
#[test]
fn restarting_from_silence_at_a_delay_the_whole_ring_holds_still_spares_the_first_slot() {
    let mut delay = CompensationDelay::new(4);
    delay.set_delay(4);
    let mut left = ramp(4);
    let mut right = ramp(4);
    delay.process(&mut left, &mut right, 4);

    delay.restart_from_silence();

    let (ring_left, ring_right) = delay.ring();
    assert_eq!(ring_left, [1.0, 0.0, 0.0, 0.0, 0.0].as_slice());
    assert_eq!(ring_right, ring_left);

    let mut next_left = vec![9.0; 4];
    let mut next_right = vec![9.0; 4];
    delay.process(&mut next_left, &mut next_right, 4);
    assert_eq!(
        next_left,
        vec![0.0; 4],
        "the slot left standing is written before the read head arrives at it"
    );
    assert_eq!(next_right, next_left);
}

#[test]
fn a_device_declaring_no_latency_needs_no_dry_line() {
    assert!(CompensationDelay::for_latency(0).is_none());
}

/// A dry line is built at the ceiling whatever its device declares, so a
/// later latency change is re-aimed into the ring the device is already
/// running rather than swapped for a fresh one holding nothing.
#[test]
fn a_dry_line_is_built_at_the_ceiling_and_aimed_at_the_declared_latency() {
    let modest = CompensationDelay::for_latency(512).expect("a latent device gets a line");
    assert_eq!(modest.capacity(), MAX_COMPENSATION_FRAMES);
    assert_eq!(modest.delay(), 512);

    let absurd = CompensationDelay::for_latency(MAX_COMPENSATION_FRAMES * 4)
        .expect("a latent device gets a line");
    assert_eq!(absurd.capacity(), MAX_COMPENSATION_FRAMES);
    assert_eq!(absurd.delay(), MAX_COMPENSATION_FRAMES);
}

/// The branch every route-line site takes, in one place: a line that holds
/// reads its hold back, and a line that holds nothing is still written.
#[test]
fn running_a_line_that_holds_nothing_writes_the_block_through_and_keeps_the_ring_current() {
    let mut delay = CompensationDelay::new(8);

    let mut passing = ramp(8);
    let mut passing_right = ramp(8);
    delay.run(&mut passing, &mut passing_right, 8);
    assert_eq!(passing, ramp(8), "a line at zero hold passes its block on");
    assert_eq!(passing_right, passing);

    delay.set_delay(4);
    let mut held = vec![-1.0; 4];
    let mut held_right = vec![-1.0; 4];
    delay.run(&mut held, &mut held_right, 4);
    assert_eq!(
        held,
        vec![5.0, 6.0, 7.0, 8.0],
        "and the hold taken up after it reads the frames that ran through while it held nothing"
    );
    assert_eq!(held_right, held);
}

/// What decides whether a re-aiming may be taken in place is the history
/// behind the write head, not where the line's device happens to sit. A
/// line whose history was cut short by a restart owes silence for any hold
/// reaching past that restart, because those slots still carry the era it
/// left.
#[test]
fn a_hold_deeper_than_the_history_behind_the_write_head_restarts_the_line() {
    let mut delay = CompensationDelay::new(8);
    delay.feed(&ramp(8), &ramp(8), 8);

    // Fed its whole capacity, so every hold the ring admits is covered.
    delay.set_delay(4);
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 0.0].as_slice(),
        "a covered hold leaves the ring exactly as the feed left it"
    );
    assert_eq!(ring_right, ring_left);
    assert_eq!(
        delay.write_position(),
        8,
        "and leaves the write head where it stood"
    );

    let mut left = vec![-1.0; 4];
    let mut right = vec![-1.0; 4];
    delay.process(&mut left, &mut right, 4);
    assert_eq!(
        left,
        vec![5.0, 6.0, 7.0, 8.0],
        "so the hold reads the material four frames behind the write head"
    );
    assert_eq!(right, left);

    // A detachment cuts the history back to the silence it laid down.
    delay.restart_from_silence();
    delay.feed(&[9.0; 2], &[9.0; 2], 2);

    // Four frames of restart silence plus two fed: a six-frame hold is the
    // deepest one still covered.
    delay.set_delay(6);
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [9.0, 9.0, -1.0, 4.0, 5.0, 0.0, 0.0, 0.0, 0.0].as_slice(),
        "a hold the history exactly covers is taken in place"
    );
    assert_eq!(ring_right, ring_left);
    assert_eq!(delay.write_position(), 2);

    delay.set_delay(7);
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [9.0, 9.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0].as_slice(),
        "one frame deeper reaches past the restart, so the line restarts at the new hold"
    );
    assert_eq!(ring_right, ring_left);
    assert_eq!(delay.write_position(), 0);
}

/// The tail call in [`CompensationDelay::process`] has to extend history
/// exactly as [`CompensationDelay::feed`]'s twin call does: a processed
/// block advances `covered` by the frames it wrote, not only by however
/// many the ring was already short of its capacity.
#[test]
fn a_processed_line_grows_its_history_exactly_as_a_fed_one() {
    let mut delay = CompensationDelay::new(8);
    delay.feed(&ramp(8), &ramp(8), 8);

    delay.set_delay(4);
    delay.restart_from_silence();

    // The restart clears the trailing four slots and puts the write head
    // back at zero, so covered is now only the four slots of silence it
    // just laid down.
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [1.0, 2.0, 3.0, 4.0, 5.0, 0.0, 0.0, 0.0, 0.0].as_slice(),
        "the restart clears exactly the trailing four slots the delay reaches"
    );
    assert_eq!(ring_right, ring_left);
    assert_eq!(
        delay.write_position(),
        0,
        "the restart puts the write head back at zero"
    );

    let mut left = vec![9.0; 2];
    let mut right = vec![9.0; 2];
    delay.process(&mut left, &mut right, 2);

    assert_eq!(
        left,
        vec![0.0, 0.0],
        "the read head is still four slots behind the write head, inside the restart's silence"
    );
    assert_eq!(right, left);

    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [9.0, 9.0, 3.0, 4.0, 5.0, 0.0, 0.0, 0.0, 0.0].as_slice(),
        "the two processed frames overwrite the first two slots and nothing else"
    );
    assert_eq!(ring_right, ring_left);
    assert_eq!(
        delay.write_position(),
        2,
        "the write head advances by the two frames just processed"
    );

    // If `process` did not advance `covered` by the frames it wrote,
    // covered would still read four here, and six is one past it: this
    // re-aiming would wrongly restart the line and zero the ring, even
    // though the two processed frames just extended history to six.
    delay.set_delay(6);
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [9.0, 9.0, 3.0, 4.0, 5.0, 0.0, 0.0, 0.0, 0.0].as_slice(),
        "a hold the grown history exactly covers is taken in place, without restarting"
    );
    assert_eq!(ring_right, ring_left);
    assert_eq!(
        delay.write_position(),
        2,
        "taking the hold in place leaves the write head where processing left it"
    );

    // One frame deeper reaches past the six frames of history the line
    // actually has, so this one does restart.
    delay.set_delay(7);
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [9.0, 9.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0].as_slice(),
        "one frame past the covered history restarts the line, zeroing the trailing seven slots"
    );
    assert_eq!(ring_right, ring_left);
    assert_eq!(
        delay.write_position(),
        0,
        "the restart puts the write head back at zero"
    );
}

/// The cost is paid only where it is owed. A ring is built silent, and
/// silence is history a hold may read, so no line pays a restart for its
/// first aiming however deep it is — which is every dry line the control
/// thread ships.
#[test]
fn a_fresh_line_takes_any_hold_without_restarting() {
    let mut delay = CompensationDelay::new(8);
    delay.feed(&ramp(3), &ramp(3), 3);

    delay.set_delay(8);

    assert_eq!(
        delay.write_position(),
        3,
        "the deepest hold the ring admits leaves the write head where the feed left it"
    );
    let (ring_left, ring_right) = delay.ring();
    assert_eq!(
        ring_left,
        [1.0, 2.0, 3.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0].as_slice(),
        "and the frames already fed still stand"
    );
    assert_eq!(ring_right, ring_left);

    let mut left = vec![-1.0; 3];
    let mut right = vec![-1.0; 3];
    delay.process(&mut left, &mut right, 3);
    assert_eq!(
        left,
        vec![0.0; 3],
        "the hold reads the ring's own silence, which is what made it covered"
    );
    assert_eq!(right, left);
}
