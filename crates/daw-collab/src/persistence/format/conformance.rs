use super::*;
use automerge::transaction::{CommitOptions, Transactable};
use automerge::{ActorId, AutoCommit, ObjType, ReadDoc, ScalarValue, Value};
use serde::Deserialize;
use std::path::PathBuf;

const FIXTURE_MANIFEST: &str = "manifest.json";

#[derive(Clone, Copy)]
enum FixtureCodec {
    Rust,
    TypeScript,
}

impl FixtureCodec {
    fn from_written_by(written_by: &str) -> Self {
        match written_by {
            "rust" => Self::Rust,
            "typescript" => Self::TypeScript,
            other => panic!("unknown fixture codec {other}"),
        }
    }
}

#[derive(Deserialize)]
struct FixtureManifest {
    bundles: Vec<CanonicalBundle>,
    fixtures: Vec<FixtureEntry>,
}

#[derive(Deserialize)]
struct CanonicalBundle {
    name: String,
    documents: Vec<CanonicalDocument>,
}

#[derive(Deserialize)]
struct CanonicalDocument {
    id: String,
    #[serde(default)]
    bytes: Vec<u8>,
    automerge: Option<CanonicalAutomerge>,
}

#[derive(Deserialize)]
struct CanonicalAutomerge {
    actors: CanonicalAutomergeActors,
    fields: Vec<(String, String)>,
}

#[derive(Deserialize)]
struct CanonicalAutomergeActors {
    rust: String,
    typescript: String,
}

impl CanonicalAutomergeActors {
    fn for_codec(&self, codec: FixtureCodec) -> &str {
        match codec {
            FixtureCodec::Rust => &self.rust,
            FixtureCodec::TypeScript => &self.typescript,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureEntry {
    name: String,
    bundle: String,
    written_by: String,
}

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/sdaw")
        .join(name)
}

fn read_fixture(name: &str) -> Vec<u8> {
    let path = fixture_path(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("missing fixture {}: {e}", path.display()))
}

fn fixture_manifest() -> FixtureManifest {
    let path = fixture_path(FIXTURE_MANIFEST);
    let contents = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("missing fixture manifest {}: {e}", path.display()));
    serde_json::from_str(&contents)
        .unwrap_or_else(|e| panic!("invalid fixture manifest {}: {e}", path.display()))
}

fn canonical_bundle(name: &str, codec: FixtureCodec) -> HashMap<DocId, Vec<u8>> {
    let manifest = fixture_manifest();
    let bundle = manifest
        .bundles
        .iter()
        .find(|bundle| bundle.name == name)
        .unwrap_or_else(|| panic!("fixture manifest has no bundle {name}"));

    bundle
        .documents
        .iter()
        .map(|document| {
            let bytes = match &document.automerge {
                Some(automerge) => {
                    automerge_doc(automerge.actors.for_codec(codec), &automerge.fields)
                }
                None => document.bytes.clone(),
            };
            (document.id.clone(), bytes)
        })
        .collect()
}

fn canonical_empty() -> HashMap<DocId, Vec<u8>> {
    canonical_bundle("empty", FixtureCodec::Rust)
}

fn canonical_single() -> HashMap<DocId, Vec<u8>> {
    canonical_bundle("single", FixtureCodec::Rust)
}

/// Four documents in the manifest's deliberately non-alphabetical order,
/// which `encodeSdawFile` inserts on the wire in that order, and whose framed
/// record sizes are all distinct (16, 20, 22 and 19 bytes). Both properties
/// matter: the first keeps the two multi-document fixtures genuinely
/// different, and the second means a total-length comparison cannot be
/// fooled by a duplicated record standing in for a dropped one.
fn canonical_multi() -> HashMap<DocId, Vec<u8>> {
    canonical_bundle("multi", FixtureCodec::Rust)
}

/// A hand-built bundle whose single DocId is not valid UTF-8 (`0xFF 0xFE`).
/// Neither `encode_sdaw` nor `encodeSdawFile` can produce this — `DocId` is a
/// `String` in both codecs — so it stands in for a corrupted or hostile file
/// that the decoders must reject.
const CORRUPT_INVALID_UTF8_DOCID: &[u8] = &[
    b'S', b'D', b'A', b'W', // magic
    0x01, 0x00, // version 1
    0x01, 0x00, // one document
    0x02, 0x00, 0x00, 0x00, // DocId length 2
    0xFF, 0xFE, // DocId bytes: invalid UTF-8
    0x04, 0x00, 0x00, 0x00, // data length 4
    0x01, 0x02, 0x03, 0x04, // data
];

/// Split an encoded bundle into its 8-byte header and the raw bytes of each
/// record, so two encodings can be compared byte-for-byte without depending on
/// record order. `None` when the bytes are not walkable as records.
fn split_records(bytes: &[u8]) -> Option<(Vec<u8>, Vec<Vec<u8>>)> {
    let mut records = Vec::new();
    let mut offset = 8;
    while offset < bytes.len() {
        let start = offset;
        for _ in 0..2 {
            let len_bytes = bytes.get(offset..offset + 4)?;
            let len = u32::from_le_bytes(len_bytes.try_into().ok()?) as usize;
            offset += 4 + len;
        }
        records.push(bytes.get(start..offset)?.to_vec());
    }
    Some((bytes.get(..8)?.to_vec(), records))
}

/// Serialize a bundle reproducibly, by canonicalising the order of the records
/// `encode_sdaw` produced.
///
/// `encode_sdaw` iterates a `HashMap`, so its record order is a fresh random
/// permutation every process and a fixture written straight from it is not
/// reproducible. This takes the encoder's real output for the *whole* bundle —
/// including its multi-document path — and only reorders the records, sorting
/// them by their raw bytes. Every byte in the result was produced by
/// `encode_sdaw`; nothing is hand-written, and crucially nothing is re-encoded
/// per record, so a defect that only manifests for multi-document bundles still
/// reaches the fixture and still reaches `decodeSdawFile`.
///
/// This canonicalises the fixture only; `encode_sdaw` is untouched.
fn encode_sdaw_sorted(bundle: &HashMap<DocId, Vec<u8>>) -> Vec<u8> {
    let encoded = encode_sdaw(bundle);
    // Canonicalising order is a fixture convenience, not a validity check. If the
    // encoder emits something that cannot be walked as records, write it verbatim
    // rather than refusing — a broken encoder has to reach `decodeSdawFile`, which
    // is the whole point of the fixture.
    let Some((mut out, mut records)) = split_records(&encoded) else {
        return encoded;
    };
    records.sort();
    for record in records {
        out.extend_from_slice(&record);
    }
    out
}

/// Build an Automerge document reproducibly.
///
/// The actor id and the commit timestamp are both pinned. Left to their defaults
/// they are a random actor and `SystemTime::now()`, which makes every regenerated
/// fixture differ and leaves a reviewer unable to verify a checked-in
/// artifact by regenerating it.
#[allow(deprecated)] // Pinned actor bytes keep canonical test fixtures reproducible.
fn automerge_doc(actor: &str, fields: &[(String, String)]) -> Vec<u8> {
    let mut doc = AutoCommit::new()
        .with_actor(ActorId::try_from(actor).expect("actor id"))
        .expect("select actor");
    for (key, value) in fields {
        doc.put(automerge::ROOT, key.as_str(), value.as_str()).expect("put field");
    }
    doc.commit_with(CommitOptions::default().with_time(0));
    doc.save()
}

/// Read a root-level string.
///
/// The JS binding stores map strings as a collaborative `Text` object while this
/// binding stores them as a `Str` scalar, so a cross-language reader has to accept
/// both. That asymmetry lives in Automerge's authoring APIs, not in the `.sdaw`
/// container these tests conform.
fn read_string(doc: &AutoCommit, key: &str) -> String {
    let (value, id) = doc
        .get(automerge::ROOT, key)
        .expect("read key")
        .unwrap_or_else(|| panic!("document has no key {key}"));
    match value {
        Value::Scalar(scalar) => match scalar.as_ref() {
            ScalarValue::Str(text) => text.to_string(),
            other => panic!("key {key} is not a string: {other:?}"),
        },
        Value::Object(ObjType::Text) => doc.text(&id).expect("read text"),
        other => panic!("key {key} is not a string: {other:?}"),
    }
}

#[test]
fn decodes_the_typescript_written_empty_bundle() {
    let decoded = decode_sdaw(&read_fixture("ts-written-empty.sdaw")).expect("decode");
    assert!(decoded.is_empty());
}

#[test]
fn encodes_an_empty_bundle_to_the_exact_bytes_typescript_wrote() {
    assert_eq!(
        encode_sdaw(&canonical_empty()),
        read_fixture("ts-written-empty.sdaw")
    );
}

#[test]
fn decodes_the_typescript_written_single_document_bundle() {
    let decoded = decode_sdaw(&read_fixture("ts-written-single.sdaw")).expect("decode");
    assert_eq!(decoded.len(), 1);
    assert_eq!(decoded["root"], vec![1, 2, 3, 4]);
}

#[test]
fn encodes_the_single_document_bundle_to_the_exact_bytes_typescript_wrote() {
    assert_eq!(
        encode_sdaw(&canonical_single()),
        read_fixture("ts-written-single.sdaw")
    );
}

#[test]
fn decodes_every_document_of_the_typescript_written_multi_document_bundle() {
    let decoded = decode_sdaw(&read_fixture("ts-written-multi.sdaw")).expect("decode");
    assert_eq!(decoded, canonical_multi());
}

#[test]
fn encodes_the_canonical_multi_document_bundle_to_the_same_records_typescript_wrote() {
    // The multi-document check is deliberately asymmetric, and this is the
    // weaker half: byte-for-byte multi-document equality is asserted only by
    // the `encodeSdawFile` conformance tests. `encode_sdaw` cannot match
    // `encodeSdawFile`'s record order, because it iterates a `HashMap` and so
    // emits records in a per-process random order.
    //
    // What *is* assertable order-independently, and still at the byte level, is
    // the multiset of raw record bytes. Comparing only the total length would be
    // blind: it cannot tell a duplicated record from a dropped one of the same
    // size. Comparing the records themselves can.
    let (our_header, mut ours) =
        split_records(&encode_sdaw(&canonical_multi())).expect("our own output walks as records");
    let (their_header, mut theirs) = split_records(&read_fixture("ts-written-multi.sdaw"))
        .expect("the fixture walks as records");

    assert_eq!(our_header, their_header);
    ours.sort();
    theirs.sort();
    assert_eq!(ours, theirs);
    assert_eq!(ours.len(), 4, "a dropped or duplicated record");
}

#[test]
fn re_encodes_the_typescript_written_multi_document_bundle_to_an_equivalent_bundle() {
    // Byte equality is not assertable here: `encode_sdaw` iterates a `HashMap` and
    // therefore emits records in a per-process random order, so it cannot reproduce
    // `encodeSdawFile`'s record order. Equivalence of the decoded bundle is what
    // the format actually guarantees.
    let decoded = decode_sdaw(&read_fixture("ts-written-multi.sdaw")).expect("decode");
    let round_tripped = decode_sdaw(&encode_sdaw(&decoded)).expect("re-decode");
    assert_eq!(round_tripped, canonical_multi());
}

#[test]
fn loads_the_automerge_documents_typescript_wrote_and_reads_their_fields() {
    let decoded = decode_sdaw(&read_fixture("ts-written-automerge.sdaw")).expect("decode");
    let root = AutoCommit::load(&decoded["root"]).expect("load root document");
    assert_eq!(read_string(&root, "name"), "conformance");
    assert_eq!(read_string(&root, "kind"), "root");
    let track = AutoCommit::load(&decoded["track_a"]).expect("load track document");
    assert_eq!(read_string(&track, "label"), "alpha");
}

#[test]
fn rejects_a_docid_that_is_not_valid_utf8() {
    let error = decode_sdaw(&read_fixture("corrupt-invalid-utf8-docid.sdaw"))
        .expect_err("a DocId that is not valid UTF-8 must be rejected");
    assert_eq!(error, SdawDecodeError::InvalidDocIdUtf8 { index: 0 });
}

#[test]
fn the_corrupt_fixture_is_the_hand_built_bundle() {
    assert_eq!(
        read_fixture("corrupt-invalid-utf8-docid.sdaw").as_slice(),
        CORRUPT_INVALID_UTF8_DOCID
    );
}

#[test]
fn the_fixture_manifest_pins_the_bundle_inventory_and_fixture_mapping() {
    let manifest = fixture_manifest();

    let mut bundles: Vec<&str> = manifest
        .bundles
        .iter()
        .map(|bundle| bundle.name.as_str())
        .collect();
    bundles.sort_unstable();
    assert_eq!(bundles, vec!["automerge", "empty", "multi", "single"]);

    let expected = [
        ("rust-written-empty.sdaw", "empty", "rust"),
        ("rust-written-single.sdaw", "single", "rust"),
        ("rust-written-multi.sdaw", "multi", "rust"),
        ("rust-written-automerge.sdaw", "automerge", "rust"),
        ("ts-written-empty.sdaw", "empty", "typescript"),
        ("ts-written-single.sdaw", "single", "typescript"),
        ("ts-written-multi.sdaw", "multi", "typescript"),
        ("ts-written-automerge.sdaw", "automerge", "typescript"),
    ];

    for (name, bundle, written_by) in expected {
        let matches = manifest
            .fixtures
            .iter()
            .filter(|fixture| {
                fixture.name == name
                    && fixture.bundle == bundle
                    && fixture.written_by == written_by
            })
            .count();
        assert_eq!(
            matches,
            1,
            "expected exactly one fixture {name} for bundle {bundle} written by {written_by}"
        );
    }
    assert_eq!(manifest.fixtures.len(), expected.len());
}

#[test]
fn rust_authored_fixtures_encode_their_manifest_bundles() {
    for fixture in fixture_manifest().fixtures {
        if fixture.written_by != "rust" {
            continue;
        }
        let encoded = encode_sdaw_sorted(&canonical_bundle(
            &fixture.bundle,
            FixtureCodec::from_written_by(&fixture.written_by),
        ));
        assert_eq!(
            encoded,
            read_fixture(&fixture.name),
            "fixture {} does not match its manifest bundle {}",
            fixture.name,
            fixture.bundle
        );
    }
}

/// Regenerates the Rust-authored fixtures, plus the shared corrupt fixture.
/// Ignored by default; run it after deliberately changing this encoder, then
/// re-run the `encodeSdawFile`/`decodeSdawFile` conformance suite — that is
/// what proves the change is still readable by the other codec:
///
///   cargo test -p daw-collab -- --ignored write_rust_authored_fixtures
///
/// Output is fully reproducible: records go out sorted by their raw bytes via
/// `encode_sdaw_sorted`, and the Automerge documents pin their actor id and commit
/// time. Regenerating against an unchanged encoder is a no-op diff, so a reviewer
/// can verify the checked-in artifacts by re-running this.
#[test]
#[ignore = "fixture generator; see the doc comment for the regeneration command"]
fn write_rust_authored_fixtures() {
    for fixture in fixture_manifest().fixtures {
        if fixture.written_by != "rust" {
            continue;
        }
        std::fs::write(
            fixture_path(&fixture.name),
            encode_sdaw_sorted(&canonical_bundle(
                &fixture.bundle,
                FixtureCodec::from_written_by(&fixture.written_by),
            )),
        )
        .expect("write fixture");
    }
    std::fs::write(
        fixture_path("corrupt-invalid-utf8-docid.sdaw"),
        CORRUPT_INVALID_UTF8_DOCID,
    )
    .expect("write corrupt fixture");
}
