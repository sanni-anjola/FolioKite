//! Every open document, with what belongs to it. A save, a prepared result or
//! an unsaved change in one tab must never touch another tab.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

/// Each document holds a password, a form and temporary copies in memory.
pub(super) const MOST: usize = 20;

struct Open<D, R> {
    doc: Arc<D>,
    result: Option<(u64, Arc<R>)>,
    /// Files added in the organizer, or the saved copy that people print from.
    added: HashMap<u64, Arc<D>>,
    dirty: bool,
}

pub(super) struct Desk<D, R>(Mutex<HashMap<u64, Open<D, R>>>);

impl<D, R> Default for Desk<D, R> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}

impl<D, R> Desk<D, R> {
    fn with<T>(&self, id: u64, f: impl FnOnce(&mut Open<D, R>) -> T) -> Option<T> {
        self.0.lock().unwrap().get_mut(&id).map(f)
    }
    pub(super) fn full(&self) -> bool {
        self.0.lock().unwrap().len() >= MOST
    }
    pub(super) fn open(&self, id: u64, doc: Arc<D>) {
        self.0.lock().unwrap().insert(
            id,
            Open {
                doc,
                result: None,
                added: HashMap::new(),
                dirty: false,
            },
        );
    }
    pub(super) fn close(&self, id: u64) -> bool {
        self.0.lock().unwrap().remove(&id).is_some()
    }
    pub(super) fn clear(&self) {
        self.0.lock().unwrap().clear();
    }
    pub(super) fn get(&self, id: u64) -> Option<Arc<D>> {
        self.with(id, |o| o.doc.clone())
    }
    /// A document of its own, or a file added to one.
    pub(super) fn find(&self, id: u64) -> Option<Arc<D>> {
        let docs = self.0.lock().unwrap();
        docs.get(&id)
            .map(|o| &o.doc)
            .or_else(|| docs.values().find_map(|o| o.added.get(&id)))
            .cloned()
    }
    pub(super) fn whose(&self, test: impl Fn(&D) -> bool) -> Option<u64> {
        let docs = self.0.lock().unwrap();
        docs.iter().find(|(_, o)| test(&o.doc)).map(|(id, _)| *id)
    }
    pub(super) fn replace(&self, id: u64, doc: Arc<D>) {
        self.with(id, |o| o.doc = doc);
    }
    pub(super) fn result(&self, result: u64) -> Option<Arc<R>> {
        let docs = self.0.lock().unwrap();
        docs.values()
            .filter_map(|o| o.result.as_ref())
            .find(|(id, _)| *id == result)
            .map(|(_, r)| r.clone())
    }
    pub(super) fn set_result(&self, id: u64, result: u64, r: Arc<R>) {
        self.with(id, |o| o.result = Some((result, r)));
    }
    pub(super) fn discard(&self, result: u64) {
        for open in self.0.lock().unwrap().values_mut() {
            open.result.take_if(|(id, _)| *id == result);
        }
    }
    pub(super) fn added(&self, id: u64) -> HashMap<u64, Arc<D>> {
        self.with(id, |o| o.added.clone()).unwrap_or_default()
    }
    pub(super) fn add(&self, id: u64, docs: impl IntoIterator<Item = (u64, Arc<D>)>) {
        self.with(id, |o| o.added.extend(docs));
    }
    pub(super) fn release_added(&self, id: u64) {
        self.with(id, |o| o.added.clear());
    }
    pub(super) fn set_dirty(&self, id: u64, dirty: bool) {
        self.with(id, |o| o.dirty = dirty);
    }
    pub(super) fn is_dirty(&self, id: u64) -> bool {
        self.with(id, |o| o.dirty).unwrap_or_default()
    }
    pub(super) fn unsaved(&self) -> usize {
        self.0.lock().unwrap().values().filter(|o| o.dirty).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documents_keep_to_themselves() {
        let desk = Desk::<&str, &str>::default();
        desk.open(1, Arc::new("one"));
        desk.open(2, Arc::new("two"));
        desk.set_result(1, 11, Arc::new("small one"));
        desk.set_result(2, 12, Arc::new("small two"));
        desk.add(1, [(21, Arc::new("print one"))]);
        desk.add(2, [(22, Arc::new("print two"))]);
        desk.set_dirty(1, true);

        // Saving again in the second document replaces only its own print copy.
        desk.release_added(2);
        desk.add(2, [(23, Arc::new("print two again"))]);
        assert_eq!(*desk.find(21).unwrap(), "print one");
        assert!(desk.find(22).is_none());

        desk.set_result(2, 13, Arc::new("smaller two"));
        assert_eq!(*desk.result(11).unwrap(), "small one");
        assert!(desk.result(12).is_none());
        desk.discard(13);
        assert!(desk.result(13).is_none() && desk.result(11).is_some());

        assert!(desk.is_dirty(1) && !desk.is_dirty(2));
        assert_eq!(desk.unsaved(), 1);

        assert!(desk.close(2));
        assert!(!desk.close(2));
        assert!(desk.get(2).is_none() && desk.find(23).is_none());
        assert_eq!(*desk.get(1).unwrap(), "one");
        assert!(desk.result(11).is_some() && desk.find(21).is_some());
        assert_eq!(desk.unsaved(), 1);
        // An added file is not a document that a tab can act on.
        assert!(desk.get(21).is_none());

        assert_eq!(desk.whose(|d| *d == "one"), Some(1));
        desk.close(1);
        assert_eq!(desk.unsaved(), 0);
        assert!(desk.result(11).is_none() && desk.find(21).is_none());
        // Late results for a closed document go nowhere.
        desk.set_result(1, 14, Arc::new("late"));
        desk.set_dirty(1, true);
        assert!(desk.result(14).is_none());
        assert_eq!(desk.unsaved(), 0);
    }
}
