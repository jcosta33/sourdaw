//! The pending parameter queue: coalescing, late writes, drain order and clearing.

use super::support::*;
use super::*;
use std::collections::HashSet;

/// Coalescing keeps the later sequence, not the later arrival. The two
/// producers take their sequence numbers before they reach a slot, so a
/// write can arrive after one already issued behind it; folding it in
/// regardless would hand the plugin a value the automation had already
/// moved past. The pending write here carries a sequence the queue has not
/// even issued yet, so the arriving one is unambiguously older.
#[test]
fn coalesce_keeps_the_newer_sequence_over_a_later_arrival() {
    let (mut slot, shared, processed) = process_recording_slot();
    let queue = &shared.pending_parameters;

    queue.slots[0].param_id.store(3, Ordering::Relaxed);
    queue.slots[0]
        .value_bits
        .store(0.9f64.to_bits(), Ordering::Relaxed);
    queue.slots[0].sequence.store(
        queue.next_sequence.load(Ordering::Relaxed) + 1,
        Ordering::Relaxed,
    );
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);

    assert!(slot.apply_parameter_on_audio_thread(3, 0.1, 0));
    render_one_block(&mut slot);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(3, 0.9, 0)]],
        "the newer sequence's value survives the write that arrived after it"
    );
}

/// `clear` drops accepted writes; it must not drop a slot's *address*. A
/// slot mid-publish belongs to the producer that won the CAS into it, and
/// freeing that slot lets the next producer claim it while its owner is
/// still storing a value — the owner's value then lands under the new
/// producer's parameter id, and the plugin is moved on a parameter nobody
/// wrote.
#[test]
fn clear_leaves_a_slot_mid_write_to_its_owner() {
    let queue = PendingParameterQueue::new();

    // The audio-thread producer wins slot 0 and stores its id: exactly the
    // state `enqueue` is in between claiming a slot and publishing it.
    let mid_write_sequence = queue.next_sequence.fetch_add(1, Ordering::Relaxed);
    assert!(queue.slots[0]
        .state
        .compare_exchange(
            PENDING_PARAMETER_EMPTY,
            PENDING_PARAMETER_INITIALIZING,
            Ordering::Acquire,
            Ordering::Relaxed,
        )
        .is_ok());
    queue.slots[0].param_id.store(7, Ordering::Release);

    queue.clear();
    assert!(queue.enqueue(9, 0.1, 0).is_ok());

    // The interrupted producer finishes its publish.
    queue.slots[0]
        .value_bits
        .store(0.9f64.to_bits(), Ordering::Relaxed);
    queue.slots[0]
        .sequence
        .store(mid_write_sequence, Ordering::Relaxed);
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    assert_eq!(
        queue.drain(&mut drained),
        2,
        "the mid-write slot and the write made after the clear are both delivered"
    );
    assert_eq!(
        drained[..2],
        [
            PendingParameterUpdate {
                param_id: 7,
                value: 0.9,
                sample_offset: 0,
            },
            PendingParameterUpdate {
                param_id: 9,
                value: 0.1,
                sample_offset: 0,
            },
        ]
    );
}

#[test]
fn pending_parameter_queue_coalesces_and_drains_latest_value() {
    let queue = PendingParameterQueue::new();

    assert!(queue.enqueue(7, 0.25, 0).is_ok());
    assert!(queue.enqueue(7, 0.75, 0).is_ok());

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut drained);

    assert_eq!(count, 1);
    assert_eq!(
        drained[0],
        PendingParameterUpdate {
            param_id: 7,
            value: 0.75,
            sample_offset: 0,
        }
    );
    assert_eq!(queue.drain(&mut drained), 0);
}

/// Repeated writes to one parameter must occupy one slot, not one each.
/// Two producers now write this queue between drains — a held knob and an
/// automation lane can both be moving the same parameter — and a queue that
/// spent a slot per write would fill from a single gesture and refuse every
/// other parameter until the next block drained it.
#[test]
fn pending_parameter_queue_folds_repeated_writes_into_one_slot() {
    let queue = PendingParameterQueue::new();

    for index in 0..=PENDING_PARAMETER_CAPACITY {
        assert!(queue.enqueue(7, index as f64, 0).is_ok(), "write {index}");
    }
    assert!(
        queue.enqueue(9, 0.5, 0).is_ok(),
        "the repeated writes left no room for another parameter"
    );

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    assert_eq!(queue.drain(&mut drained), 2);
    assert_eq!(
        drained[..2],
        [
            PendingParameterUpdate {
                param_id: 7,
                value: PENDING_PARAMETER_CAPACITY as f64,
                sample_offset: 0,
            },
            PendingParameterUpdate {
                param_id: 9,
                value: 0.5,
                sample_offset: 0,
            },
        ]
    );
}

/// A ramp that fills every slot with distinct sample offsets of one
/// parameter still ends on its newest point: the full queue folds the
/// write into the parameter's latest slot instead of refusing it. A
/// parameter the queue holds no slot for stays refused.
/// Mutation: return `Err` when no slot is free — the newest point is lost.
#[test]
fn a_full_queue_folds_a_ramps_newest_point_into_its_last_slot() {
    let queue = PendingParameterQueue::new();
    for index in 0..PENDING_PARAMETER_CAPACITY {
        assert!(
            queue.enqueue(1, index as f64 / 100.0, index as u32).is_ok(),
            "point {index}"
        );
    }

    assert!(queue.enqueue(1, 0.99, 100).is_ok());
    assert_eq!(
        queue.enqueue(2, 0.5, 0),
        Err(()),
        "a parameter the full queue holds no slot for is refused"
    );

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut drained);
    assert_eq!(count, PENDING_PARAMETER_CAPACITY);
    assert_eq!(
        drained[count - 1],
        PendingParameterUpdate {
            param_id: 1,
            value: 0.99,
            sample_offset: 100,
        }
    );
    assert!(
        drained[..count]
            .windows(2)
            .all(|pair| pair[0].sample_offset <= pair[1].sample_offset),
        "the drain stays ordered by sample offset"
    );
}

/// A write folded into a full queue below the newest point's offset takes
/// that point's value and keeps its higher offset; no other point of the
/// parameter moves.
/// Mutation: `max_by_key` -> `min_by_key` folds into the oldest point.
/// Mutation: store `new_offset` instead of the later of the two offsets.
#[test]
fn a_full_queue_fold_below_the_newest_offset_keeps_the_newest_offset() {
    let queue = PendingParameterQueue::new();
    let original: Vec<PendingParameterUpdate> = (0..PENDING_PARAMETER_CAPACITY)
        .map(|index| PendingParameterUpdate {
            param_id: 1,
            value: index as f64 / 100.0,
            sample_offset: index as u32 * 2,
        })
        .collect();
    for update in &original {
        assert!(queue
            .enqueue(update.param_id, update.value, update.sample_offset)
            .is_ok());
    }

    // Offset 11 is held by no point, so the write reaches the fold rather
    // than coalescing into an existing point.
    assert!(queue.enqueue(1, 0.77, 11).is_ok());

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut drained);
    assert_eq!(count, PENDING_PARAMETER_CAPACITY);
    let newest = PENDING_PARAMETER_CAPACITY - 1;
    assert_eq!(
        drained[newest],
        PendingParameterUpdate {
            param_id: 1,
            value: 0.77,
            sample_offset: newest as u32 * 2,
        }
    );
    assert_eq!(&drained[..newest], &original[..newest]);
}

#[test]
fn pending_parameter_queue_rejects_new_ids_when_full() {
    let queue = PendingParameterQueue::new();

    for index in 0..PENDING_PARAMETER_CAPACITY {
        assert!(queue.enqueue(index as u32, index as f64, 0).is_ok());
    }

    assert_eq!(queue.enqueue(999, 0.5, 0), Err(()));

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut drained);

    assert_eq!(count, PENDING_PARAMETER_CAPACITY);
    assert_eq!(
        drained[0],
        PendingParameterUpdate {
            param_id: 0,
            value: 0.0,
            sample_offset: 0,
        }
    );
    assert_eq!(
        drained[PENDING_PARAMETER_CAPACITY - 1],
        PendingParameterUpdate {
            param_id: (PENDING_PARAMETER_CAPACITY - 1) as u32,
            value: (PENDING_PARAMETER_CAPACITY - 1) as f64,
            sample_offset: 0,
        }
    );
}

#[test]
fn pending_parameter_queue_keeps_updates_when_drain_output_is_full() {
    let queue = PendingParameterQueue::new();

    assert!(queue.enqueue(1, 0.1, 0).is_ok());
    assert!(queue.enqueue(2, 0.2, 0).is_ok());

    let mut first_drain = [PendingParameterUpdate::default(); 1];
    assert_eq!(queue.drain(&mut first_drain), 1);
    assert_eq!(
        first_drain[0],
        PendingParameterUpdate {
            param_id: 1,
            value: 0.1,
            sample_offset: 0,
        }
    );

    let mut second_drain = [PendingParameterUpdate::default(); 1];
    assert_eq!(queue.drain(&mut second_drain), 1);
    assert_eq!(
        second_drain[0],
        PendingParameterUpdate {
            param_id: 2,
            value: 0.2,
            sample_offset: 0,
        }
    );
}

/// Automation hands one parameter several points inside one block, and
/// each is a point of the ramp rather than a newer value replacing an older
/// one: every point is drained, in the order of the samples they apply at,
/// with the other parameter's point between them. Folding them by parameter
/// id — the per-id coalescing UI writes rely on — would hand the plugin the
/// ramp's last value at the wrong sample and nothing else.
#[test]
fn pending_parameter_queue_keeps_every_point_of_a_ramp_in_sample_order() {
    let queue = PendingParameterQueue::new();

    assert!(queue.enqueue(4, 0.8, 200).is_ok());
    assert!(queue.enqueue(4, 0.2, 10).is_ok());
    assert!(queue.enqueue(7, 0.5, 100).is_ok());
    assert!(queue.enqueue(4, 0.6, 10).is_ok());

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut drained);

    assert_eq!(
        drained[..count],
        [
            PendingParameterUpdate {
                param_id: 4,
                value: 0.6,
                sample_offset: 10,
            },
            PendingParameterUpdate {
                param_id: 7,
                value: 0.5,
                sample_offset: 100,
            },
            PendingParameterUpdate {
                param_id: 4,
                value: 0.8,
                sample_offset: 200,
            },
        ],
        "distinct samples stay distinct points, in sample order; two writes at \
         one sample still fold to the later"
    );
}

#[test]
fn pending_parameter_queue_drains_latest_duplicate_param_by_sequence() {
    let queue = PendingParameterQueue::new();
    queue.slots[0].param_id.store(7, Ordering::Relaxed);
    queue.slots[0]
        .value_bits
        .store(0.9f64.to_bits(), Ordering::Relaxed);
    queue.slots[0].sequence.store(2, Ordering::Relaxed);
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);
    queue.slots[1].param_id.store(7, Ordering::Relaxed);
    queue.slots[1]
        .value_bits
        .store(0.1f64.to_bits(), Ordering::Relaxed);
    queue.slots[1].sequence.store(1, Ordering::Relaxed);
    queue.slots[1]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut drained);

    assert_eq!(count, 1);
    assert_eq!(
        drained[0],
        PendingParameterUpdate {
            param_id: 7,
            value: 0.9,
            sample_offset: 0,
        }
    );
}

#[test]
fn pending_parameter_queue_drains_unique_params_in_sequence_order() {
    let queue = PendingParameterQueue::new();
    queue.slots[0].param_id.store(1, Ordering::Relaxed);
    queue.slots[0]
        .value_bits
        .store(0.1f64.to_bits(), Ordering::Relaxed);
    queue.slots[0].sequence.store(3, Ordering::Relaxed);
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);
    queue.slots[1].param_id.store(2, Ordering::Relaxed);
    queue.slots[1]
        .value_bits
        .store(0.2f64.to_bits(), Ordering::Relaxed);
    queue.slots[1].sequence.store(2, Ordering::Relaxed);
    queue.slots[1]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut drained);

    assert_eq!(count, 2);
    assert_eq!(
        drained[0],
        PendingParameterUpdate {
            param_id: 2,
            value: 0.2,
            sample_offset: 0,
        }
    );
    assert_eq!(
        drained[1],
        PendingParameterUpdate {
            param_id: 1,
            value: 0.1,
            sample_offset: 0,
        }
    );
}

#[test]
fn pending_parameter_queue_clear_invalidates_accepted_updates() {
    let queue = PendingParameterQueue::new();

    assert!(queue.enqueue(7, 0.75, 0).is_ok());
    assert!(queue.has_pending());
    queue.clear();

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    assert_eq!(queue.drain(&mut drained), 0);
    assert!(!queue.has_pending());
}

#[test]
fn the_pending_id_snapshot_ignores_a_reused_slot_until_its_new_id_is_published() {
    let queue = PendingParameterQueue::new();
    assert!(queue.enqueue(7, 0.25, 0).is_ok());
    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    assert_eq!(queue.drain(&mut drained), 1);
    assert!(queue.slots[0]
        .state
        .compare_exchange(
            PENDING_PARAMETER_EMPTY,
            PENDING_PARAMETER_INITIALIZING,
            Ordering::Acquire,
            Ordering::Relaxed,
        )
        .is_ok());

    assert!(queue.has_pending());
    assert_eq!(queue.published_parameter_ids().next(), None);
    queue.slots[0].param_id.store(9, Ordering::Release);
    assert_eq!(queue.published_parameter_ids().next(), None);
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);
    assert_eq!(
        queue.published_parameter_ids().collect::<HashSet<_>>(),
        [9].into_iter().collect()
    );
}

#[test]
fn the_pending_id_snapshot_includes_a_claimed_published_slot() {
    let queue = PendingParameterQueue::new();
    assert!(queue.enqueue(7, 0.75, 0).is_ok());
    assert!(queue.slots[0]
        .state
        .compare_exchange(
            PENDING_PARAMETER_READY,
            PENDING_PARAMETER_WRITING,
            Ordering::Acquire,
            Ordering::Relaxed,
        )
        .is_ok());
    assert!(queue.enqueue(9, 0.25, 0).is_ok());

    assert_eq!(
        queue.published_parameter_ids().collect::<HashSet<_>>(),
        [7, 9].into_iter().collect()
    );
}

#[test]
fn the_pending_id_traversal_keeps_a_write_that_moves_to_an_earlier_slot() {
    let queue = PendingParameterQueue::new();
    assert!(queue.enqueue(99, 0.0, 0).is_ok());
    assert!(queue.enqueue(7, 0.25, 10).is_ok());
    assert!(queue.enqueue(9, 0.5, 0).is_ok());
    let mut placeholder = [PendingParameterUpdate::default(); 1];
    assert_eq!(queue.drain(&mut placeholder), 1);
    assert_eq!(placeholder[0].param_id, 99);

    let mut ids = queue.published_parameter_ids();
    assert_eq!(ids.next(), Some(9));
    assert!(queue.enqueue(7, 0.75, 20).is_ok());
    queue.mark_pending_late();

    assert_eq!(
        queue.slots[1].state.load(Ordering::Acquire),
        PENDING_PARAMETER_EMPTY
    );
    assert_eq!(
        queue.slots[0].value_bits.load(Ordering::Relaxed),
        0.75f64.to_bits()
    );
    assert_eq!(ids.next(), Some(7));
    assert_eq!(ids.next(), None);

    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    assert_eq!(queue.drain(&mut drained), 2);
    assert_eq!(
        drained[1],
        PendingParameterUpdate {
            param_id: 7,
            value: 0.75,
            sample_offset: 0,
        }
    );
}

#[test]
fn process_drain_reads_updates_enqueued_for_runtime_delivery() {
    let queue = PendingParameterQueue::new();
    assert!(queue.enqueue(11, 0.42, 0).is_ok());

    let mut scratch = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = drain_pending_parameters_for_process(&queue, &mut scratch);

    assert_eq!(count, 1);
    assert_eq!(
        scratch[0],
        PendingParameterUpdate {
            param_id: 11,
            value: 0.42,
            sample_offset: 0,
        }
    );
    assert_eq!(
        drain_pending_parameters_for_process(&queue, &mut scratch),
        0
    );
}

#[test]
fn touch_acquisition_discards_only_selected_scheduled_values() {
    use daw_plugin_host::HostParameterOrigin;
    let queue = PendingParameterQueue::new();
    assert!(queue
        .enqueue_with_origin(4, 0.1, 24, HostParameterOrigin::Scheduled)
        .is_ok());
    assert!(queue.enqueue(4, 0.4, 0).is_ok());
    assert!(queue.enqueue(4, 0.5, 16).is_ok());
    assert!(queue
        .enqueue_with_origin(8, 0.8, 40, HostParameterOrigin::Scheduled)
        .is_ok());
    assert!(queue.acquire_live(4, 0.7, || true));

    let mut values = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut values);
    assert_eq!(
        values[..count],
        [
            PendingParameterUpdate {
                param_id: 4,
                value: 0.7,
                sample_offset: 0
            },
            PendingParameterUpdate {
                param_id: 4,
                value: 0.5,
                sample_offset: 16
            },
            PendingParameterUpdate {
                param_id: 8,
                value: 0.8,
                sample_offset: 40
            },
        ]
    );
}

#[test]
fn touch_refusal_preserves_all_prior_values_and_never_calls_runtime_without_capacity() {
    let queue = PendingParameterQueue::new();
    for id in 0..PENDING_PARAMETER_CAPACITY as u32 {
        assert!(queue.enqueue(id, f64::from(id), id).is_ok());
    }
    assert!(!queue.acquire_live(4, 0.7, || panic!("full live queue cannot acquire runtime")));
    let mut values = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let count = queue.drain(&mut values);
    assert_eq!(count, PENDING_PARAMETER_CAPACITY);
    for (id, value) in values[..count].iter().enumerate() {
        assert_eq!(
            (value.param_id, value.value, value.sample_offset),
            (id as u32, id as f64, id as u32)
        );
    }

    assert!(queue.enqueue(4, 0.3, 20).is_ok());
    assert!(!queue.acquire_live(4, 0.9, || false));
    assert_eq!(queue.drain(&mut values), 1);
    assert_eq!(
        values[0],
        PendingParameterUpdate {
            param_id: 4,
            value: 0.3,
            sample_offset: 20
        }
    );
}

#[test]
fn late_and_full_folds_keep_the_newest_values_origin() {
    use daw_plugin_host::HostParameterOrigin;
    let queue = PendingParameterQueue::new();
    for offset in 0..PENDING_PARAMETER_CAPACITY as u32 {
        assert!(queue
            .enqueue_with_origin(4, 0.1, offset, HostParameterOrigin::Scheduled)
            .is_ok());
    }
    assert!(queue.enqueue(4, 0.6, 100).is_ok());
    queue.mark_pending_late();
    assert!(queue.acquire_live(8, 0.8, || true));

    let mut values = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    let mut origins = [HostParameterOrigin::Live; PENDING_PARAMETER_CAPACITY];
    let count = queue.drain_with_origins(&mut values, &mut origins);
    assert_eq!(
        values[..count],
        [
            PendingParameterUpdate {
                param_id: 4,
                value: 0.6,
                sample_offset: 0
            },
            PendingParameterUpdate {
                param_id: 8,
                value: 0.8,
                sample_offset: 0
            },
        ]
    );
    assert_eq!(origins[..count], [HostParameterOrigin::Live; 2]);
}
