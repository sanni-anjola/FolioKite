use super::*;
use foliokite_engines::document::ocr::{
    Engine, Input, Job, MISSING, PageResult, Recognizer, Summary, Word,
};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::Condvar,
    time::Duration,
};
use tauri::ipc::{InvokeBody, Request};

pub(super) fn local_engine(app: &AppHandle) -> Result<Engine> {
    let resources = engines(app).ok_or(MISSING)?;
    let resources = if cfg!(windows) {
        resources.join("ocr")
    } else {
        resources
    };
    let mut candidates = Vec::new();
    candidates.push(Engine {
        binary: resources.join(if cfg!(windows) {
            "tesseract.exe"
        } else {
            "tesseract"
        }),
        data: resources.join("tessdata"),
    });
    #[cfg(all(target_os = "macos", debug_assertions))]
    for prefix in ["/opt/homebrew", "/usr/local"] {
        candidates.push(Engine {
            binary: PathBuf::from(prefix).join("bin/tesseract"),
            data: PathBuf::from(prefix).join("share/tessdata"),
        });
    }
    #[cfg(target_os = "linux")]
    for data in [
        "/usr/share/tesseract-ocr/5/tessdata",
        "/usr/share/tessdata",
        "/usr/share/tesseract/tessdata",
    ] {
        candidates.push(Engine {
            binary: "/usr/bin/tesseract".into(),
            data: data.into(),
        });
    }
    #[cfg(all(windows, debug_assertions))]
    if let Some(dir) = std::env::var_os("ProgramFiles") {
        let root = PathBuf::from(dir).join("Tesseract-OCR");
        candidates.push(Engine {
            binary: root.join("tesseract.exe"),
            data: root.join("tessdata"),
        });
    }
    candidates
        .into_iter()
        .find(Engine::available)
        .ok_or_else(|| MISSING.into())
}

struct Pipeline {
    job: Option<Job>,
    pending: Option<u32>,
    last_requested: u32,
    workers: usize,
    in_flight: usize,
    upcoming: VecDeque<u32>,
    dispatched: BTreeSet<u32>,
    prefetched: BTreeMap<u32, Result<Option<PageResult>>>,
    completed: BTreeMap<u32, PageResult>,
    commit_order: VecDeque<u32>,
    error: Option<String>,
}

pub(super) struct Active {
    doc: Arc<Document>,
    recognizer: Arc<Recognizer>,
    cancel: Flag,
    state: Mutex<Pipeline>,
    changed: Condvar,
}

impl Active {
    fn new(doc: Arc<Document>, job: Job, pages: Option<Vec<u32>>, cancel: Flag) -> Arc<Self> {
        let recognizer = job.recognizer();
        let workers = (std::thread::available_parallelism().map_or(2, usize::from) / 2).clamp(1, 4);
        let mut upcoming = VecDeque::new();
        if let Some(list) = pages {
            let mut prev = 0;
            if list.iter().all(|&n| {
                let ok = n > prev && n <= doc.pages;
                prev = n;
                ok
            }) {
                upcoming.extend(list);
            }
        }
        let active = Arc::new(Self {
            doc,
            recognizer,
            cancel,
            state: Mutex::new(Pipeline {
                job: Some(job),
                pending: None,
                last_requested: 0,
                workers,
                in_flight: 0,
                upcoming,
                dispatched: BTreeSet::new(),
                prefetched: BTreeMap::new(),
                completed: BTreeMap::new(),
                commit_order: VecDeque::new(),
                error: None,
            }),
            changed: Condvar::new(),
        });
        active.pump();
        active
    }

    fn pump(self: &Arc<Self>) {
        let mut to_spawn = Vec::new();
        {
            let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            while !self.cancel.load(Ordering::Relaxed)
                && s.error.is_none()
                && s.in_flight + s.prefetched.len() < s.workers
            {
                let Some(n) = s.upcoming.pop_front() else {
                    break;
                };
                if n <= s.last_requested || s.dispatched.contains(&n) {
                    continue;
                }
                s.dispatched.insert(n);
                s.in_flight += 1;
                to_spawn.push(n);
            }
        }
        for n in to_spawn {
            let active = Arc::clone(self);
            tauri::async_runtime::spawn_blocking(move || {
                let res = active
                    .recognizer
                    .recognize(&active.doc, n, Input::Auto, &active.cancel);
                {
                    let mut s = active.state.lock().unwrap_or_else(|e| e.into_inner());
                    s.in_flight -= 1;
                    s.prefetched.insert(n, res);
                    active.changed.notify_all();
                }
            });
        }
    }

    fn flush_commits(doc: &Document, s: &mut Pipeline, cancel: &AtomicBool) -> Result<()> {
        while let Some(&front) = s.commit_order.front() {
            let Some(outcome) = s.completed.remove(&front) else {
                break;
            };
            s.commit_order.pop_front();
            if let Some(job) = s.job.as_mut() {
                job.commit(doc, outcome, cancel)?;
            }
        }
        Ok(())
    }

    fn page(self: &Arc<Self>, number: u32) -> Result<Vec<u8>> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.pending.is_some() {
            return Err("Finish the previous OCR page first.".into());
        }
        if let Some(err) = &s.error {
            return Err(err.clone());
        }
        if self.cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        if number <= s.last_requested || number > self.doc.pages {
            return Err("Invalid OCR page order.".into());
        }
        s.last_requested = number;
        s.commit_order.push_back(number);

        let res = if s.dispatched.contains(&number) {
            while !s.prefetched.contains_key(&number)
                && !self.cancel.load(Ordering::Relaxed)
                && s.error.is_none()
            {
                let (guard, _) = self
                    .changed
                    .wait_timeout(s, Duration::from_millis(15))
                    .unwrap_or_else(|e| e.into_inner());
                s = guard;
            }
            if let Some(err) = &s.error {
                return Err(err.clone());
            }
            if self.cancel.load(Ordering::Relaxed) {
                return Err("Cancelled".into());
            }
            s.prefetched
                .remove(&number)
                .ok_or_else(|| "OCR stopped.".to_string())?
        } else {
            while s.in_flight >= s.workers
                && !self.cancel.load(Ordering::Relaxed)
                && s.error.is_none()
            {
                let (guard, _) = self
                    .changed
                    .wait_timeout(s, Duration::from_millis(15))
                    .unwrap_or_else(|e| e.into_inner());
                s = guard;
            }
            if let Some(err) = &s.error {
                return Err(err.clone());
            }
            if self.cancel.load(Ordering::Relaxed) {
                return Err("Cancelled".into());
            }
            s.in_flight += 1;
            drop(s);
            let res = self
                .recognizer
                .recognize(&self.doc, number, Input::Auto, &self.cancel);
            s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            s.in_flight -= 1;
            self.changed.notify_all();
            res
        };

        match res? {
            Some(outcome) => {
                s.completed.insert(number, outcome);
                Self::flush_commits(&self.doc, &mut s, &self.cancel)?;
                drop(s);
                self.pump();
                Ok(Vec::new())
            }
            None => {
                s.pending = Some(number);
                drop(s);
                self.pump();
                let res = self.doc.for_render(number, &self.cancel);
                if res.is_err() {
                    let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if s.pending == Some(number) {
                        s.pending = None;
                    }
                }
                res
            }
        }
    }

    fn feed(self: &Arc<Self>, bytes: Vec<u8>) -> Result<()> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let n = s.pending.take().ok_or("No pending page.")?;
        if let Some(err) = &s.error {
            return Err(err.clone());
        }
        if self.cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        if bytes == [0] {
            let outcome = self
                .recognizer
                .recognize(&self.doc, n, Input::Existing, &self.cancel)?
                .ok_or("Couldn’t recognize this page.")?;
            s.completed.insert(n, outcome);
            Self::flush_commits(&self.doc, &mut s, &self.cancel)?;
            drop(s);
            self.pump();
            return Ok(());
        }
        while s.in_flight >= s.workers
            && !self.cancel.load(Ordering::Relaxed)
            && s.error.is_none()
        {
            let (guard, _) = self
                .changed
                .wait_timeout(s, Duration::from_millis(15))
                .unwrap_or_else(|e| e.into_inner());
            s = guard;
        }
        if let Some(err) = &s.error {
            return Err(err.clone());
        }
        if self.cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        s.in_flight += 1;
        drop(s);
        let active = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            let res = active
                .recognizer
                .recognize(&active.doc, n, Input::Png(&bytes), &active.cancel);
            {
                let mut s = active.state.lock().unwrap_or_else(|e| e.into_inner());
                s.in_flight -= 1;
                match res {
                    Ok(Some(outcome)) => {
                        s.completed.insert(n, outcome);
                    }
                    Ok(None) => {
                        s.error
                            .get_or_insert_with(|| "Couldn’t recognize this page.".into());
                    }
                    Err(e) => {
                        s.error.get_or_insert(e);
                    }
                }
                active.changed.notify_all();
            }
            active.pump();
        });
        Ok(())
    }

    fn finish(self: &Arc<Self>) -> Result<(Option<Prepared>, Summary)> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while s.in_flight > 0 {
            let (guard, _) = self
                .changed
                .wait_timeout(s, Duration::from_millis(15))
                .unwrap_or_else(|e| e.into_inner());
            s = guard;
        }
        if s.pending.is_some() {
            return Err("A page has not been processed.".into());
        }
        if let Some(err) = s.error.take() {
            return Err(err);
        }
        if self.cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        Self::flush_commits(&self.doc, &mut s, &self.cancel)?;
        let job = s.job.take().ok_or("OCR stopped.")?;
        drop(s);
        job.finish(&self.doc, &self.cancel)
    }

    fn abort(self: &Arc<Self>) {
        self.cancel.store(true, Ordering::Relaxed);
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.upcoming.clear();
        self.changed.notify_all();
        while s.in_flight > 0 {
            let (guard, _) = self
                .changed
                .wait_timeout(s, Duration::from_millis(15))
                .unwrap_or_else(|e| e.into_inner());
            s = guard;
        }
        s.job.take();
    }
}

#[derive(Serialize)]
pub(super) struct ResultInfo {
    output: Option<Output>,
    summary: Summary,
}

#[tauri::command]
pub(super) async fn ocr_begin(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    pages: Option<Vec<u32>>,
) -> Result<()> {
    let doc = session.get(id)?;
    let engine = local_engine(&app)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        doc.start_ocr(engine, plan, &cancel)
            .map(|job| Active::new(doc, job, pages, cancel))
    })
    .await
    .map_err(|_| "Couldn’t start OCR.".to_string())
    .and_then(|r| r);
    match result {
        Ok(active) => {
            *session.ocr.lock().unwrap() = Some(active);
            Ok(())
        }
        Err(e) => {
            session.job.lock().unwrap().take();
            Err(e)
        }
    }
}

fn active(session: &Session) -> Result<Arc<Active>> {
    session
        .ocr
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "OCR has stopped.".into())
}

#[tauri::command]
pub(super) async fn ocr_page(session: State<'_, Session>, number: u32) -> Result<Response> {
    let state = active(&session)?;
    tauri::async_runtime::spawn_blocking(move || state.page(number).map(Response::new))
        .await
        .map_err(|_| "Couldn’t read this page.")?
}

#[tauri::command]
pub(super) async fn ocr_feed(session: State<'_, Session>, request: Request<'_>) -> Result<()> {
    let state = active(&session)?;
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("Expected OCR image data.".into());
    };
    let bytes = raw.clone();
    tauri::async_runtime::spawn_blocking(move || state.feed(bytes))
        .await
        .map_err(|_| "Couldn’t recognize this page.")?
}

#[tauri::command]
pub(super) async fn ocr_finish(session: State<'_, Session>, id: u64) -> Result<ResultInfo> {
    let state = session
        .ocr
        .lock()
        .unwrap()
        .take()
        .ok_or("OCR has stopped.")?;
    let result = tauri::async_runtime::spawn_blocking(move || state.finish()).await;
    let mut lease = session.job.lock().unwrap();
    let cancel = lease.take().ok_or("OCR stopped.")?;
    let (prepared, summary) = result.map_err(|_| "Couldn’t finish OCR.")??;
    session.get(id)?;
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let output = prepared.map(|result| {
        let key = session.next.fetch_add(1, Ordering::Relaxed);
        let info = Output {
            id: key,
            bytes: result.pdf.bytes,
            profile: None,
            limit: None,
        };
        session.docs.set_result(id, key, Arc::new(result));
        info
    });
    Ok(ResultInfo { output, summary })
}

#[tauri::command]
pub(super) async fn ocr_abort(session: State<'_, Session>) -> Result<()> {
    let state = session.ocr.lock().unwrap().take();
    if let Some(state) = state {
        if let Some(flag) = session.job.lock().unwrap().take() {
            flag.store(true, Ordering::Relaxed);
        }
        let _ = tauri::async_runtime::spawn_blocking(move || state.abort()).await;
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn ocr_words(
    session: State<'_, Session>,
    id: u64,
    number: u32,
) -> Result<Vec<Word>> {
    let result = session.prepared(id)?;
    tauri::async_runtime::spawn_blocking(move || result.pdf.recognized_words(number))
        .await
        .map_err(|_| "Couldn’t load the recognized text.")?
}
