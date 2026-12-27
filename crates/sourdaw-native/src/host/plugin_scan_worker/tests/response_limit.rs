//! Response size limits and parameter-list serialization bound..

use super::support::*;
use super::*;

/// One `ScannedParameterDescriptor` at the scanner's own text caps: a
/// 128-byte name beside a 128-byte module, a full-width id, three
/// full-width floats, every boolean set. The largest single descriptor any
/// scan can legally produce.
fn maximal_parameter(id: u32) -> ScannedParameterDescriptor {
    ScannedParameterDescriptor {
        id,
        name: "n".repeat(128),
        module: Some("m".repeat(128)),
        min_value: f64::MIN,
        max_value: f64::MAX,
        default_value: 1.0,
        is_automatable: true,
        is_modulatable: true,
        is_stepped: true,
        is_enum: true,
    }
}

fn maximal_instance_response() -> (WorkerResponse<ScannedInstance>, usize) {
    let response = WorkerResponse {
        worker_pid: std::process::id().wrapping_add(1),
        result: Ok(ScannedInstance {
            parameters: (0..MAX_RESPONSE_PARAMETERS as u32)
                .map(maximal_parameter)
                .collect(),
            capabilities: ScannedInstanceCapabilities::default(),
        }),
    };
    let bytes = serde_json::to_vec(&response)
        .expect("a maximal instance response should serialize")
        .len();
    (response, bytes)
}

/// The measurement [`MAX_RESPONSE_BYTES`] is sized from, enforced rather
/// than trusted: a parameter list at the policy ceiling
/// ([`MAX_RESPONSE_PARAMETERS`]), every descriptor maximal, must fit under
/// the cap with at least twofold headroom. Mutation this catches: growing
/// the descriptors' serialized shape, or shrinking the cap below what this
/// build's own scanner can emit.
#[test]
fn the_response_limit_admits_the_stated_worst_case_parameter_list() {
    let (_, bytes) = maximal_instance_response();
    let bytes = bytes as u64;

    assert!(
        bytes <= MAX_RESPONSE_BYTES,
        "the measured worst case ({MAX_RESPONSE_PARAMETERS} maximal descriptors, \
             {bytes} bytes compact) must fit the response cap of {MAX_RESPONSE_BYTES}"
    );
    assert!(
        bytes * 2 <= MAX_RESPONSE_BYTES,
        "the cap must keep headroom above the measured worst case: \
             {bytes} bytes doubled already exceeds {MAX_RESPONSE_BYTES}"
    );
}

/// #3866: a parameter list over the FORMER 256 KiB cap is written whole.
/// Before the cap was resized, this response was refused, the helper exited
/// 3, and the registry row was stored as if the plugin had never answered.
/// Mutation this catches: restoring the old cap fails the write below.
#[test]
fn a_parameter_list_over_the_former_cap_is_written_in_full() {
    const FORMER_MAX_RESPONSE_BYTES: u64 = 256 * 1024;
    let parameter_count = 2_048u32;
    let response = WorkerResponse {
        worker_pid: std::process::id().wrapping_add(1),
        result: Ok(ScannedInstance {
            parameters: (0..parameter_count).map(maximal_parameter).collect(),
            capabilities: ScannedInstanceCapabilities::default(),
        }),
    };
    let expected_len = serde_json::to_vec(&response)
        .expect("the response should serialize")
        .len();
    assert!(
        expected_len as u64 > FORMER_MAX_RESPONSE_BYTES,
        "the synthetic list must exceed the former cap for this test to prove \
             anything: {expected_len} bytes"
    );

    let directory = ResponseDirectory::create().expect("the response directory should be created");
    let response_path = directory.path.join("metadata.json");

    write_response(&response_path, &response)
        .expect("a parameter list over the former cap must be written in full");

    let written = fs::read(&response_path).expect("the written response should be readable");
    assert_eq!(written.len(), expected_len);
    let parsed: WorkerResponse<ScannedInstance> =
        serde_json::from_slice(&written).expect("the written response should parse");
    let scanned = parsed
        .result
        .expect("the response should carry the instance");
    assert_eq!(
        scanned.parameters.len(),
        parameter_count as usize,
        "every parameter must survive the response"
    );
    assert_eq!(
        scanned.parameters.last().expect("a non-empty list").id,
        parameter_count - 1,
        "the last parameter must be the real one, not a truncated remnant"
    );
}

/// The exit-3 refusal is the helper's own limit, named as such: the
/// supervisor message carries the limit, never reads as plugin silence,
/// and is classified as a response-limit refusal rather than a process
/// failure (#2911's distinction, #3866's wording).
#[cfg(unix)]
#[test]
fn a_response_write_refusal_names_the_helpers_limit() {
    let path = Path::new("/plugins/Innocent.clap");
    let status = exit_status_for_code(RESPONSE_WRITE_REFUSAL_EXIT_CODE);

    let message = process_failure(
        path,
        &status,
        before_spawn(SHORT_VOLUME),
        storage_full_probe,
    );

    assert!(
        message
            .to_string()
            .contains(&MAX_RESPONSE_BYTES.to_string()),
        "the refusal must name the helper's limit so the plugin is not blamed \
             for its silence: {message}"
    );
    assert!(
        !message.is_process_failure(),
        "a response-write refusal must never be classified as a process failure: {message}"
    );
    assert!(message.is_response_limit_refusal());
}

/// The oversized-response refusal carries the one number the refusing side
/// can actually measure, and classifies as the helper's limit.
#[test]
fn an_oversized_response_refusal_names_the_size_and_the_helpers_limit() {
    let error = ScanFailure::ResponseOverLimit { bytes: 700_000 };

    assert!(
        error.to_string().contains("700000")
            && error.to_string().contains(&MAX_RESPONSE_BYTES.to_string()),
        "the refusal must name both the measured size and the helper's limit: {error}"
    );
    assert!(
        !error.is_process_failure(),
        "a limit refusal is data-level, never quarantine evidence: {error}"
    );
    assert!(error.is_response_limit_refusal());
}

/// Only the helper's own limit refusals classify as such — a timeout, a
/// crash, or any other refusal must keep its own classification.
#[test]
fn only_the_helpers_own_limit_refusals_are_response_limit_refusals() {
    assert!(write_refused("/plugins/X.clap").is_response_limit_refusal());
    assert!(ScanFailure::ResponseOverLimit { bytes: 1 }.is_response_limit_refusal());
    assert!(!ScanFailure::TimedOut.is_response_limit_refusal());
    assert!(!exited_unsuccessfully("/plugins/Broken.clap").is_response_limit_refusal());
    assert!(!ScanFailure::Refused("deadline".to_string()).is_response_limit_refusal());
}
