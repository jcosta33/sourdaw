//! A Levain bank commit hands the displaced bank to a retired slot instead of
//! dropping it, an abort does the same with the staged bank, and
//! `release_retired_bank` frees it later in bounded steps.
//!
//! `device_process_rt.rs` proves the commit and the abort trip no allocation
//! guard. This file proves the other half of the claim, that the frees did not
//! vanish: a counting allocator sees none during the commit or abort and sees
//! them during the release, one bounded step at a time.
//!
//! Disposal uses the same slot: `retire_sample_bank` moves the sounding bank
//! into it, so a disposed instance drains in bounded steps and is freed with
//! nothing bank-sized left.
//!
//! The counters are per thread, so tests running in parallel do not see each
//! other's allocations.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

use daw_dsp::levain::LevainInstance;

const SAMPLE_RATE: f32 = 48_000.0;
const SAMPLE_FRAMES: u32 = 480;
const BANK_SAMPLES: u32 = 24;
const STEP_ENTRIES: u32 = 4;
/// Allocations beside the PCM entries that one release step may free: the
/// pool's `Arc` (first step) or, in the last step, the bank's zone-map
/// vectors, transition store, instrument id and the pool's entry vector,
/// with one to spare. Moves only if those structures gain or lose a heap part.
const STEP_STORAGE_FREES: usize = 8;

struct CountingAllocator;

thread_local! {
    static ALLOCATIONS: Cell<usize> = const { Cell::new(0) };
    static DEALLOCATIONS: Cell<usize> = const { Cell::new(0) };
    static DEALLOCATED_BYTES: Cell<usize> = const { Cell::new(0) };
}

// SAFETY: every request is forwarded unchanged to `System`, which upholds the `GlobalAlloc`
// contract; the only extra work is bumping const-initialised thread-local `Cell<usize>`
// counters, which neither allocate nor unwind.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.with(|count| count.set(count.get() + 1));
        // SAFETY: `layout` is the caller's, who must satisfy `GlobalAlloc::alloc`'s contract
        // (non-zero size); it is passed to `System` untouched.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        DEALLOCATIONS.with(|count| count.set(count.get() + 1));
        DEALLOCATED_BYTES.with(|bytes| bytes.set(bytes.get() + layout.size()));
        // SAFETY: `GlobalAlloc::dealloc`'s contract makes `ptr` a block this allocator returned
        // from `alloc` with this same `layout`, and `alloc` forwards to `System`, so `System`
        // allocated it.
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

struct Counted<T> {
    value: T,
    allocations: usize,
    deallocations: usize,
    deallocated_bytes: usize,
}

fn counted<T>(run: impl FnOnce() -> T) -> Counted<T> {
    ALLOCATIONS.with(|count| count.set(0));
    DEALLOCATIONS.with(|count| count.set(0));
    DEALLOCATED_BYTES.with(|bytes| bytes.set(0));
    let value = run();
    Counted {
        value,
        allocations: ALLOCATIONS.with(Cell::get),
        deallocations: DEALLOCATIONS.with(Cell::get),
        deallocated_bytes: DEALLOCATED_BYTES.with(Cell::get),
    }
}

fn pcm() -> Vec<f32> {
    (0..SAMPLE_FRAMES)
        .map(|i| (i as f32 / SAMPLE_RATE * 220.0 * std::f32::consts::TAU).sin() * 0.5)
        .collect()
}

/// Stage a complete bank of `BANK_SAMPLES` samples (`stage_bank_of` takes the count), one zone and one legato
/// transition per sample, ready to commit.
fn stage_bank(instance: &mut LevainInstance, instrument_id: &str) {
    stage_bank_of(instance, instrument_id, BANK_SAMPLES);
}

fn stage_bank_of(instance: &mut LevainInstance, instrument_id: &str, samples: u32) {
    instance.begin_sample_bank(instrument_id);
    for index in 0..samples {
        // One note per zone keeps the zone map's arena inside its cap for a large bank.
        let key = (index % 128) as u8;
        let sample_id = instance
            .add_sample(pcm(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        instance.add_zone(
            index,
            sample_id,
            0,
            60,
            0.0,
            key,
            key,
            0,
            127,
            0,
            1,
            0,
            false,
            1,
            0,
            SAMPLE_FRAMES,
            0,
            0.0,
            0.005,
            0.1,
            1.0,
            0.3,
        );
        instance.add_legato_transition((index % 12) as i8, 0, 3, sample_id, 20.0, None);
    }
    assert!(instance.build_zone_map(1, 1));
}

fn committed_instance() -> LevainInstance {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    stage_bank(&mut instance, "violin-1");
    assert!(instance.commit_sample_bank());
    instance
}

/// Release the retired bank to done, one bounded step at a time, and assert
/// each step stays inside its budget and allocates nothing. Returns the number
/// of steps taken and the allocations they freed between them.
fn release_in_bounded_steps(instance: &mut LevainInstance) -> (usize, usize) {
    let mut steps = 0;
    let mut total_frees = 0;
    loop {
        let step = counted(|| instance.release_retired_bank(STEP_ENTRIES));
        steps += 1;
        total_frees += step.deallocations;
        assert_eq!(step.allocations, 0, "releasing must not allocate");
        // Every step is held to the budget, the last one included: the step
        // that empties the slot also drops the bank's non-PCM storage, which
        // `STEP_STORAGE_FREES` allows for, and nothing more.
        assert!(
            step.deallocations <= STEP_ENTRIES as usize + STEP_STORAGE_FREES,
            "step {steps} freed {} allocations, past its {STEP_ENTRIES}-entry budget",
            step.deallocations
        );
        if step.value {
            return (steps, total_frees);
        }
    }
}

#[test]
fn a_commit_frees_nothing_and_the_release_steps_free_the_bank_in_bounded_pieces() {
    let mut instance = committed_instance();
    stage_bank(&mut instance, "cello");

    let commit = counted(|| instance.commit_sample_bank());
    assert!(commit.value, "the staged bank should commit");
    assert_eq!(
        (commit.allocations, commit.deallocations),
        (0, 0),
        "a commit must neither allocate nor free"
    );
    assert!(instance.has_retired_bank());

    let (steps, total_frees) = release_in_bounded_steps(&mut instance);

    assert!(
        steps > 1,
        "the retired bank should take several bounded steps to free, took {steps}"
    );
    assert!(
        total_frees >= BANK_SAMPLES as usize,
        "the release freed only {total_frees} allocations, so the retired PCM was not freed"
    );
    assert!(!instance.has_retired_bank());
    assert!(
        instance.release_retired_bank(STEP_ENTRIES),
        "an empty slot is already released"
    );
}

#[test]
fn an_abort_frees_nothing_and_the_release_steps_free_the_staged_bank() {
    let mut instance = committed_instance();
    stage_bank(&mut instance, "cello");

    let abort = counted(|| instance.abort_sample_bank());
    assert!(abort.value, "the staged bank should have been retired");
    assert_eq!(
        (abort.allocations, abort.deallocations),
        (0, 0),
        "an abort must neither allocate nor free"
    );
    assert!(instance.has_retired_bank());

    let (steps, total_frees) = release_in_bounded_steps(&mut instance);

    assert!(
        steps > 1,
        "the aborted bank should take several bounded steps to free, took {steps}"
    );
    assert!(
        total_frees >= BANK_SAMPLES as usize,
        "the release freed only {total_frees} allocations, so the aborted PCM was not freed"
    );
    assert!(!instance.has_retired_bank());

    let begin = counted(|| instance.begin_sample_bank("viola"));
    assert_eq!(
        begin.deallocations, 0,
        "begin_sample_bank freed {} allocations after the aborted bank was fully released",
        begin.deallocations
    );
}

#[test]
fn an_abort_whose_follower_holds_the_last_reference_to_the_pool_drains_in_steps() {
    let mut owner = LevainInstance::new(SAMPLE_RATE, 8);
    stage_bank(&mut owner, "violin-1");
    assert!(owner.publish_sample_bank("levain-retirement-abort-shared-bank"));
    assert!(owner.commit_sample_bank());

    let mut follower = LevainInstance::new(SAMPLE_RATE, 8);
    follower.begin_sample_bank("violin-1");
    assert!(follower.attach_sample_bank("levain-retirement-abort-shared-bank"));
    assert!(follower.build_zone_map(0, 0));
    drop(owner);

    let abort = counted(|| follower.abort_sample_bank());
    assert!(
        abort.value,
        "the follower's staged bank should have been retired"
    );
    assert_eq!(
        (abort.allocations, abort.deallocations),
        (0, 0),
        "an abort holding the last reference to the pool must neither allocate nor free"
    );

    let (steps, total_frees) = release_in_bounded_steps(&mut follower);

    assert!(
        steps > 1,
        "the last reference to the pool should drain in several bounded steps, took {steps}"
    );
    assert!(
        total_frees >= BANK_SAMPLES as usize,
        "the release freed only {total_frees} allocations, so the pool's PCM was not freed"
    );
    assert!(!follower.has_retired_bank());
}

#[test]
fn releasing_a_pool_a_sibling_shares_only_drops_a_reference() {
    let mut owner = LevainInstance::new(SAMPLE_RATE, 8);
    stage_bank(&mut owner, "violin-1");
    assert!(owner.publish_sample_bank("levain-retirement-shared-bank"));
    assert!(owner.commit_sample_bank());
    let shared_bytes = owner.sample_bank_bytes();
    assert!(shared_bytes > 0.0);

    let mut follower = LevainInstance::new(SAMPLE_RATE, 8);
    follower.begin_sample_bank("violin-1");
    assert!(follower.attach_sample_bank("levain-retirement-shared-bank"));
    assert!(follower.build_zone_map(0, 0));
    assert!(follower.commit_sample_bank());

    stage_bank(&mut follower, "cello");
    assert!(follower.commit_sample_bank());
    assert!(follower.has_retired_bank());

    let release = counted(|| follower.release_retired_bank(STEP_ENTRIES));
    assert!(
        release.value,
        "a shared pool is released by one decrement, in one step"
    );
    assert!(
        release.deallocations < BANK_SAMPLES as usize,
        "the release freed {} allocations, which means it freed the sibling's PCM",
        release.deallocations
    );
    assert_eq!(
        owner.sample_bank_bytes(),
        shared_bytes,
        "the owner's PCM must outlive the follower's release"
    );
}

#[test]
fn beginning_a_bank_after_a_full_paced_release_frees_nothing() {
    let mut instance = committed_instance();
    stage_bank(&mut instance, "cello");
    assert!(instance.commit_sample_bank());
    while !instance.release_retired_bank(STEP_ENTRIES) {}
    assert!(!instance.has_retired_bank());

    let begin = counted(|| instance.begin_sample_bank("viola"));

    assert_eq!(
        begin.deallocations, 0,
        "begin_sample_bank freed {} allocations after the retired bank was fully released",
        begin.deallocations
    );
}

#[test]
fn beginning_the_next_bank_frees_a_retired_bank_nobody_released() {
    let mut instance = committed_instance();
    stage_bank(&mut instance, "cello");
    assert!(instance.commit_sample_bank());
    assert!(instance.has_retired_bank());

    instance.begin_sample_bank("viola");

    assert!(
        !instance.has_retired_bank(),
        "begin_sample_bank must leave the retired slot empty so the next commit can use it"
    );
}

/// Commit a bank of `samples` samples, free what the commit displaced, then
/// drain the instance for disposal: retire the sounding bank and release it in
/// bounded steps. Returns the instance with nothing bank-sized left in it.
fn drained_instance(samples: u32) -> LevainInstance {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    stage_bank_of(&mut instance, "violin-1", samples);
    assert!(instance.commit_sample_bank());
    while !instance.release_retired_bank(STEP_ENTRIES) {}
    assert!(instance.retire_sample_bank());
    release_in_bounded_steps(&mut instance);
    assert!(!instance.has_retired_bank());
    instance
}

#[test]
fn retiring_the_sounding_bank_frees_nothing_and_the_release_steps_free_it() {
    let mut instance = LevainInstance::new(SAMPLE_RATE, 8);
    stage_bank(&mut instance, "violin-1");
    assert!(instance.commit_sample_bank());
    while !instance.release_retired_bank(STEP_ENTRIES) {}

    let retire = counted(|| instance.retire_sample_bank());

    assert!(retire.value, "the sounding bank should have been retired");
    assert_eq!(
        retire.deallocations, 0,
        "retiring the sounding bank must free nothing"
    );
    assert!(
        retire.allocations <= 1,
        "retiring allocated {} times, past the one empty replacement pool",
        retire.allocations
    );
    assert!(instance.has_retired_bank());

    let (steps, total_frees) = release_in_bounded_steps(&mut instance);

    assert!(
        steps > 1,
        "the retired sounding bank should take several bounded steps to free, took {steps}"
    );
    assert!(
        total_frees >= BANK_SAMPLES as usize,
        "the release freed only {total_frees} allocations, so the sounding PCM was not freed"
    );
    assert!(!instance.has_retired_bank());
    assert!(
        !instance.retire_sample_bank(),
        "an emptied instance has no sounding bank left to retire"
    );
}

#[test]
fn dropping_a_drained_instance_frees_the_same_bytes_whatever_the_bank_size() {
    let small = drained_instance(4);
    let large = drained_instance(400);

    let small_drop = counted(move || drop(small));
    let large_drop = counted(move || drop(large));

    assert_eq!(
        small_drop.deallocated_bytes, large_drop.deallocated_bytes,
        "dropping a drained instance freed a different number of bytes for a 4-sample and a 400-sample bank"
    );
    assert!(
        large_drop.deallocated_bytes > 0,
        "the drop freed nothing, so the counter did not observe the engine"
    );
}

#[test]
fn dropping_an_undrained_instance_frees_more_for_a_larger_bank() {
    let mut small = LevainInstance::new(SAMPLE_RATE, 8);
    stage_bank_of(&mut small, "violin-1", 4);
    assert!(small.commit_sample_bank());
    while !small.release_retired_bank(STEP_ENTRIES) {}
    let mut large = LevainInstance::new(SAMPLE_RATE, 8);
    stage_bank_of(&mut large, "violin-1", 400);
    assert!(large.commit_sample_bank());
    while !large.release_retired_bank(STEP_ENTRIES) {}

    let small_drop = counted(move || drop(small));
    let large_drop = counted(move || drop(large));

    assert!(
        large_drop.deallocated_bytes > small_drop.deallocated_bytes,
        "an undrained drop must scale with the bank, or the drained comparison proves nothing"
    );
}

#[test]
fn a_committed_bank_and_an_unreleased_retired_bank_both_drain_before_the_drop() {
    let mut instance = committed_instance();
    stage_bank(&mut instance, "cello");
    assert!(instance.commit_sample_bank());
    assert!(
        instance.has_retired_bank(),
        "the first bank is still retired"
    );

    assert!(
        !instance.retire_sample_bank(),
        "the slot is occupied, so the sounding bank cannot be retired yet"
    );
    while !instance.release_retired_bank(STEP_ENTRIES) {}
    assert!(instance.retire_sample_bank());
    while !instance.release_retired_bank(STEP_ENTRIES) {}

    let baseline_instance = drained_instance(4);
    let drop_cost = counted(move || drop(instance));
    let baseline = counted(move || drop(baseline_instance));
    assert_eq!(drop_cost.deallocated_bytes, baseline.deallocated_bytes);
}
