use std::collections::HashMap;

use automerge::AutoCommit;

use crate::schema::{DocId, DOC_PREFIX_ROOT};

use super::error::DocumentStoreError;
use super::DocumentStore;

/// Reject a bundle carrying a document that shadows the project root.
///
/// `DOC_PREFIX_ROOT` is the root document's whole id, not a namespace prefix
/// like `track_`, so any other id starting with it is a second document
/// claiming to be the project. Every entry point that takes a bundle applies
/// this: a check on the read path alone would let the app write a `.sdaw` it
/// can never reopen.
///
/// The message names only what the bundle actually holds — a bundle with a
/// shadowing id and no `root` carries zero roots, not two.
fn reject_root_shadowing<'ids>(
    ids: impl IntoIterator<Item = &'ids str>,
) -> Result<(), DocumentStoreError> {
    let mut has_root = false;
    let mut shadowing: Vec<DocId> = Vec::new();

    for id in ids {
        if id == DOC_PREFIX_ROOT {
            has_root = true;
        } else if id.starts_with(DOC_PREFIX_ROOT) {
            shadowing.push(id.to_string());
        }
    }

    if shadowing.is_empty() {
        return Ok(());
    }

    shadowing.sort_unstable();
    if has_root {
        return Err(DocumentStoreError::MultipleRootDocuments { shadowing });
    }

    Err(DocumentStoreError::OnlyShadowingRootDocuments { shadowing })
}

fn load_document(doc_id: &str, bytes: &[u8]) -> Result<AutoCommit, DocumentStoreError> {
    AutoCommit::load(bytes).map_err(|source| DocumentStoreError::LoadDocument {
        doc_id: doc_id.to_string(),
        source: Box::new(source),
    })
}

impl DocumentStore {
    /// Load documents from a map of DocId -> binary, replacing current state.
    ///
    /// `DOC_PREFIX_ROOT` is the root document's whole id, not a namespace
    /// prefix like `track_`, so the root is matched by equality. Matching it by
    /// prefix let any `root…`-named document stand in for the project, and with
    /// more than one match the winner varied with `HashMap` iteration order —
    /// `export_root_json` would then hand the frontend a different document run
    /// to run. A bundle carrying a root-shadowing id is rejected rather than
    /// resolved by guesswork.
    pub fn load_all(bundle: HashMap<DocId, Vec<u8>>) -> Result<Self, DocumentStoreError> {
        reject_root_shadowing(bundle.keys().map(String::as_str))?;

        let mut docs = HashMap::new();

        for (id, bytes) in bundle {
            let doc = load_document(&id, &bytes)?;
            docs.insert(id, doc);
        }

        let root_id = DOC_PREFIX_ROOT.to_string();
        if !docs.contains_key(&root_id) {
            return Err(DocumentStoreError::MissingRootDocument);
        }

        Ok(Self { docs, root_id })
    }

    /// Merge an external bundle into the current store.
    /// Documents with matching IDs are merged; new documents are inserted.
    ///
    /// Root-shadowing ids are rejected here too, before anything is inserted or
    /// merged: accepting one on this path and refusing it in `load_all` let the
    /// app save a `.sdaw` it could never reopen.
    ///
    /// The merge is atomic: every record is loaded and merged into staged
    /// candidates before anything is published, so a corrupt or unmergeable
    /// late record returns `Err` with the live store byte-identical to before
    /// the call. Publishing records one at a time failed after earlier records
    /// had already mutated the authoritative store.
    pub fn merge_bundle(
        &mut self,
        bundle: HashMap<DocId, Vec<u8>>,
    ) -> Result<MergeResult, DocumentStoreError> {
        reject_root_shadowing(bundle.keys().map(String::as_str))?;

        let mut incoming_docs = HashMap::new();
        for (id, bytes) in bundle {
            let doc = load_document(&id, &bytes)?;
            incoming_docs.insert(id, doc);
        }

        let mut result = MergeResult::default();
        let mut staged: HashMap<DocId, AutoCommit> = HashMap::new();

        for (id, mut incoming) in incoming_docs {
            if let Some(existing) = self.docs.get(&id) {
                let mut candidate = existing.clone();
                if let Err(source) = candidate.merge(&mut incoming) {
                    return Err(DocumentStoreError::MergeDocument {
                        doc_id: id,
                        source: Box::new(source),
                    });
                }
                result.merged_doc_ids.push(id.clone());
                staged.insert(id, candidate);
            } else {
                result.new_doc_ids.push(id.clone());
                staged.insert(id, incoming);
            }
        }

        self.docs.extend(staged);

        Ok(result)
    }
}

/// Summary of a merge operation.
#[derive(Debug, Default)]
pub struct MergeResult {
    /// Document IDs that were merged with existing documents.
    pub merged_doc_ids: Vec<DocId>,
    /// Document IDs that were newly added (not previously present).
    pub new_doc_ids: Vec<DocId>,
}

#[cfg(test)]
mod tests {
    use super::*;

    use automerge::transaction::Transactable;

    use super::super::error::wrote;

    fn project(name: &str) -> DocumentStore {
        DocumentStore::create_project(name, 48000).expect("project creation must succeed")
    }

    /// `DocumentStore` is not `Debug`, so `expect_err` is unavailable.
    fn load_error(bundle: HashMap<DocId, Vec<u8>>, expectation: &str) -> String {
        match DocumentStore::load_all(bundle) {
            Ok(_) => panic!("{expectation}"),
            Err(error) => error.to_string(),
        }
    }

    /// A two-record bundle whose iteration order puts the valid record first
    /// and a corrupt record second, in this process. Placeholder entries pick
    /// a corrupt key that iterates after the valid key; payloads are then
    /// assigned to those existing keys, which never changes iteration order.
    /// Returns the bundle and the corrupt record's key, since the key that
    /// iterates second depends on this process's hash seed.
    fn bundle_with_valid_before_corrupt(
        valid: (DocId, Vec<u8>),
        corrupt_bytes: Vec<u8>,
    ) -> (HashMap<DocId, Vec<u8>>, DocId) {
        for index in 0..64 {
            let corrupt_id: DocId = format!("track_corrupt_{index}");
            let mut bundle = HashMap::with_capacity(2);
            bundle.insert(valid.0.clone(), Vec::new());
            bundle.insert(corrupt_id.clone(), Vec::new());

            if bundle.keys().next().expect("two entries") != &valid.0 {
                continue;
            }

            bundle.insert(valid.0, valid.1);
            bundle.insert(corrupt_id.clone(), corrupt_bytes);
            return (bundle, corrupt_id);
        }

        panic!("no candidate corrupt key iterates after the valid key in this process");
    }

    #[test]
    fn merge_bundle_adds_new_docs() {
        let mut store_a = project("Project A");
        store_a.create_child_doc("track_1".to_string());

        let mut store_b = project("Project B");
        store_b.create_child_doc("track_2".to_string());

        let bundle_b = store_b.save_all();
        let result = store_a
            .merge_bundle(bundle_b)
            .expect("merge should succeed");

        assert!(result.new_doc_ids.contains(&"track_2".to_string()));
        assert!(result.merged_doc_ids.contains(&"root".to_string()));
    }

    /// Regression: `merge_bundle` published records one at a time, so a corrupt
    /// later record returned `Err` after the earlier record had already mutated
    /// the authoritative store. A rejected bundle must fail with every
    /// pre-state document byte-identical and the document-id set untouched —
    /// whether the earlier record would have updated an existing document or
    /// inserted a new one.
    #[test]
    fn merge_bundle_with_a_corrupt_late_record_leaves_the_store_unchanged() {
        let corrupt_bytes = b"not an automerge document".to_vec();

        for (label, early_id) in [
            (
                "the early record updates an existing document",
                "root".to_string(),
            ),
            (
                "the early record inserts a new document",
                "track_guest".to_string(),
            ),
        ] {
            let mut store = project("Host");
            store.create_child_doc("track_stay".to_string());

            let mut incoming = project("Incoming");
            incoming.create_child_doc("track_guest".to_string());
            let mut incoming_bundle = incoming.save_all();
            let early_bytes = incoming_bundle
                .remove(&early_id)
                .expect("the incoming project saved this id");

            let (bundle, corrupt_id) =
                bundle_with_valid_before_corrupt((early_id, early_bytes), corrupt_bytes.clone());

            let before = store.save_all();
            let error = store
                .merge_bundle(bundle)
                .expect_err("the corrupt late record must fail the whole merge");
            assert!(
                error
                    .to_string()
                    .contains(format!("Failed to load document {corrupt_id}").as_str()),
                "{label}: the corrupt late record must be the failure, got: {error}"
            );

            let after = store.save_all();
            assert_eq!(before, after, "{label}: a rejected merge mutated the store");
            assert!(
                store.get_doc("track_guest").is_none(),
                "{label}: a rejected merge must not publish the early record"
            );
            assert!(
                store.get_doc(&corrupt_id).is_none(),
                "{label}: a rejected merge must not publish the corrupt record"
            );
        }
    }

    /// The happy path is unchanged by making the merge atomic: ids that matched
    /// existing documents are merged, new ids are inserted, and merged content
    /// is readable from the host root.
    #[test]
    fn merge_bundle_with_all_valid_records_still_works() {
        let mut store_a = project("Host");
        store_a.create_child_doc("track_keep".to_string());

        let mut store_b = project("Incoming");
        store_b.create_child_doc("track_new".to_string());
        if let Some(root) = store_b.get_doc_mut("root") {
            wrote(
                root.put(automerge::ROOT, "bundle_marker", "incoming"),
                "bundle_marker",
            )
            .expect("root marker write must succeed");
        }

        let result = store_a
            .merge_bundle(store_b.save_all())
            .expect("a fully valid bundle must merge");

        assert_eq!(result.merged_doc_ids, vec!["root".to_string()]);
        assert_eq!(result.new_doc_ids, vec!["track_new".to_string()]);
        assert_eq!(store_a.doc_ids().len(), 3);
        assert!(store_a.get_doc("track_new").is_some());
        let json = store_a
            .export_root_json()
            .expect("the merged root must export");
        assert_eq!(
            json["bundle_marker"], "incoming",
            "merged content must land in the host root"
        );
    }

    #[test]
    fn load_all_fails_without_root() {
        let mut bundle = HashMap::new();
        let mut doc = AutoCommit::new();
        bundle.insert("track_orphan".to_string(), doc.save());

        let result = DocumentStore::load_all(bundle);
        assert!(result.is_err());
    }

    /// A prefix match let `root_backup` take over as the project root, and with
    /// both present the winner varied with hash order. Ambiguity is now an
    /// error rather than a coin flip.
    #[test]
    fn load_all_rejects_a_bundle_with_a_root_shadowing_document() {
        let mut store = project("Shadowed");
        let mut bundle = store.save_all();
        let root_bytes = bundle
            .get("root")
            .expect("the saved bundle carries a root")
            .clone();
        bundle.insert("root_backup".to_string(), root_bytes);

        let error = load_error(bundle, "an ambiguous root must not be resolved");

        assert_eq!(
            error,
            "Bundle carries more than one root document: root, root_backup"
        );
    }

    /// Without the real root present, a lone `root_backup` used to be adopted
    /// silently as the project.
    ///
    /// The bundle carries zero roots, so the rejection must not claim it
    /// carries two — the id it names has to be an id the bundle actually holds.
    #[test]
    fn load_all_does_not_adopt_a_root_shadowing_document_as_the_project() {
        let mut store = project("Shadowed");
        let mut bundle = store.save_all();
        let root_bytes = bundle.remove("root").expect("the saved bundle has a root");
        bundle.insert("root_backup".to_string(), root_bytes);

        let error = load_error(
            bundle,
            "a root-shadowing id must not stand in for the project",
        );

        assert_eq!(
            error,
            "Bundle carries no root document, only ids shadowing it: root_backup"
        );
    }

    /// `merge_bundle` used to accept exactly the bundle `load_all` refuses, so
    /// the app could write a `.sdaw` and then never reopen it.
    #[test]
    fn merge_bundle_rejects_a_root_shadowing_document() {
        let mut store = project("Host");
        let mut incoming = project("Incoming");
        let mut bundle = incoming.save_all();
        let root_bytes = bundle
            .get("root")
            .expect("the saved bundle carries a root")
            .clone();
        bundle.insert("root_backup".to_string(), root_bytes);

        let error = store
            .merge_bundle(bundle)
            .expect_err("a bundle the loader refuses must not be merged either");

        assert_eq!(
            error.to_string(),
            "Bundle carries more than one root document: root, root_backup"
        );
        assert!(
            store.get_doc("root_backup").is_none(),
            "a rejected bundle must leave nothing behind"
        );
        assert_eq!(
            store.doc_ids().len(),
            1,
            "a rejected bundle must not insert or merge anything"
        );
    }

    /// The read and write paths must agree on what a bundle may contain, or a
    /// saved project stops being loadable.
    #[test]
    fn merge_bundle_and_load_all_reject_the_same_bundles() {
        let mut store = project("Shadowed");
        let mut bundle = store.save_all();
        let root_bytes = bundle.remove("root").expect("the saved bundle has a root");
        bundle.insert("root_backup".to_string(), root_bytes);

        let merge_error = project("Host")
            .merge_bundle(bundle.clone())
            .expect_err("the merge path refuses a root-shadowing bundle");
        let load_error = load_error(bundle, "the load path refuses a root-shadowing bundle");

        assert_eq!(merge_error.to_string(), load_error);
    }
}
