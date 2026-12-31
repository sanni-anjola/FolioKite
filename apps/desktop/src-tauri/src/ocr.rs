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

/// A crash on one page ends OCR with a message instead of leaving it waiting.
fn guarded<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
        .unwrap_or_else(|_| Err("Couldn’t recognize this page.".into()))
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

    /// Everything that waits for a page counts on its worker to report back.
    fn recognize(&self, n: u32, input: Input<'_>) -> Result<Option<PageResult>> {
        guarded(|| self.recognizer.recognize(&self.doc, n, input, &self.cancel))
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
                let res = active.recognize(n, Input::Auto);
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
            let res = self.recognize(number, Input::Auto);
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
        while s.in_flight >= s.workers && !self.cancel.load(Ordering::Relaxed) && s.error.is_none()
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
            let res = active.recognize(n, Input::Png(&bytes));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_crash_on_one_page_is_an_error() {
        assert_eq!(guarded(|| Ok(1)), Ok(1));
        assert!(guarded(|| -> Result<()> { panic!("page") }).is_err());
    }
}

/// The order of work, with a script in place of Tesseract. It reads the width
/// of a picture as its text, and every page has a width of its own.
#[cfg(all(test, unix))]
mod pipeline {
    use super::*;
    use std::{
        fs,
        io::Write,
        path::Path,
        process::{Command, Stdio},
        sync::mpsc,
        time::Instant,
    };

    const ENGINE: &str = r#"#!/bin/sh
here=$(dirname "$0")
width=$(head -c 20 "$1" | LC_ALL=C sed -n '2s/ .*//p')
mkdir "$here/busy/$width"
ls "$here/busy" | wc -l >> "$here/load"
# The first page takes longest, so later ones overtake it.
# Tesseract is one process, so stopping this one has to stop the wait as well.
if [ -e "$here/slow" ]; then exec sleep 20; elif [ "$width" = 301 ]; then sleep 0.6; else sleep 0.1; fi
rmdir "$here/busy/$width"
[ -e "$here/fail-$width" ] && exit 1
printf 'level\tpage_num\n5\t1\t1\t1\t1\t1\t10\t10\t100\t20\t95\twidth%s\n' "$width"
"#;
    /// 675 by 900 pixels.
    const PICTURE: &[u8] = include_bytes!("../ocr-test.png");

    #[derive(Clone, Copy)]
    enum Kind {
        /// One picture that fills the page. The app reads it without PDF.js.
        Scan,
        /// The app has to draw this one first.
        Drawn,
    }
    use Kind::{Drawn, Scan};

    fn qpdf() -> PathBuf {
        std::env::var_os("QPDF").map_or_else(|| "qpdf".into(), PathBuf::from)
    }

    fn document(dir: &Path, pages: &[Kind]) -> Arc<Document> {
        let mut objects = vec![
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            format!(
                "<< /Type /Pages /Count {} /Kids [{}] >>",
                pages.len(),
                (0..pages.len())
                    .map(|i| format!("{} 0 R ", 3 + i * 3))
                    .collect::<String>()
            )
            .into_bytes(),
        ];
        let stream = |dict: String, data: &[u8]| {
            let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
            out.extend_from_slice(data);
            out.extend_from_slice(b"\nendstream");
            out
        };
        let mut noise = 7u32;
        for (i, kind) in pages.iter().enumerate() {
            let id = 3 + i * 3;
            let (w, h) = match kind {
                Scan => (301 + i, 400),
                Drawn => (675, 900),
            };
            let text = match kind {
                Scan => format!("q {w} 0 0 {h} 0 0 cm /Scan Do Q"),
                Drawn => "0 0 10 10 re f".into(),
            };
            objects.push(
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Contents {} 0 R \
                     /Resources << /XObject << /Scan {} 0 R >> >> >>",
                    id + 1,
                    id + 2
                )
                .into_bytes(),
            );
            objects.push(stream(String::new(), text.as_bytes()));
            // Noise does not get smaller, and OCR leaves small pictures alone.
            let pixels: Vec<u8> = (0..w * h)
                .map(|_| {
                    noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    (noise >> 24) as u8
                })
                .collect();
            objects.push(stream(
                format!(
                    "/Type /XObject /Subtype /Image /Width {w} /Height {h} \
                     /BitsPerComponent 8 /ColorSpace /DeviceGray"
                ),
                &pixels,
            ));
        }
        let mut data = b"%PDF-1.7\n".to_vec();
        let mut table = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
        for (i, body) in objects.iter().enumerate() {
            table += &format!("{:010} 00000 n \n", data.len());
            data.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
            data.extend_from_slice(body);
            data.extend_from_slice(b"\nendobj\n");
        }
        table += &format!(
            "trailer\n<< /Root 1 0 R /Size {} >>\nstartxref\n{}\n%%EOF\n",
            objects.len() + 1,
            data.len()
        );
        data.extend_from_slice(table.as_bytes());
        let (raw, path) = (dir.join("raw.pdf"), dir.join("scans.pdf"));
        fs::write(&raw, data).unwrap();
        // Compress the pictures the way scanners do.
        let done = Command::new(qpdf()).arg(raw).arg(&path).status().unwrap();
        assert!(done.success());
        Arc::new(Document::open(qpdf(), path, &AtomicBool::new(false)).unwrap())
    }

    fn start(dir: &Path, pages: &[Kind]) -> Arc<Active> {
        fs::create_dir(dir.join("busy")).unwrap();
        for name in ["eng.traineddata", "pdf.ttf"] {
            fs::write(dir.join(name), "data").unwrap();
        }
        let binary = dir.join("tesseract");
        // Another process writes the script. Linux refuses to run a program that
        // a test starting at the same moment could still have open.
        let mut shell = Command::new("sh")
            .args(["-c", r#"cat > "$0" && chmod 700 "$0""#])
            .arg(&binary)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = shell.stdin.take().unwrap();
        input.write_all(ENGINE.as_bytes()).unwrap();
        drop(input);
        assert!(shell.wait().unwrap().success());
        let engine = Engine {
            binary,
            data: dir.into(),
        };
        let doc = document(dir, pages);
        let cancel = Flag::default();
        let job = doc.start_ocr(engine, Rotation::default(), &cancel).unwrap();
        Active::new(doc, job, Some((1..=pages.len() as u32).collect()), cancel)
    }

    /// Fail instead of hanging when nothing reports back.
    fn soon<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || tx.send(work()));
        rx.recv_timeout(Duration::from_secs(15))
            .expect("OCR did not come back")
    }

    /// Ask for every page, the way the window does.
    fn read(active: &Arc<Active>, pages: u32, picture: &[u8]) -> Result<()> {
        for n in 1..=pages {
            if !active.page(n)?.is_empty() {
                active.feed(picture.to_vec())?;
            }
        }
        Ok(())
    }

    fn texts(copy: &Prepared, page: u32) -> Vec<String> {
        let words = copy.pdf.recognized_words(page).unwrap();
        words.into_iter().map(|w| w.text).collect()
    }

    #[test]
    fn words_land_on_their_own_page_and_few_workers_run() {
        let dir = tempfile::tempdir().unwrap();
        let active = start(dir.path(), &[Scan; 8]);
        let workers = active.state.lock().unwrap().workers;
        let (copy, summary) = soon(move || {
            read(&active, 8, &[])?;
            active.finish()
        })
        .unwrap();
        let copy = copy.unwrap();
        for n in 1..=8 {
            assert_eq!(texts(&copy, n), [format!("width{}", 300 + n)]);
        }
        assert_eq!((summary.added, summary.words), (8, 8));
        let load = fs::read_to_string(dir.path().join("load")).unwrap();
        let load: Vec<usize> = load.lines().map(|n| n.trim().parse().unwrap()).collect();
        assert_eq!(load.len(), 8, "every page is read once");
        let most = *load.iter().max().unwrap();
        assert!(most <= workers && (workers == 1 || most > 1), "{load:?}");
    }

    #[test]
    fn drawn_pages_and_scans_mix() {
        let dir = tempfile::tempdir().unwrap();
        let active = start(dir.path(), &[Scan, Drawn, Scan, Drawn]);
        let (copy, summary) = soon(move || {
            assert!(active.page(1)?.is_empty());
            assert!(!active.page(2)?.is_empty());
            assert!(active.page(3).unwrap_err().contains("previous"));
            // It has text already.
            active.feed(vec![0])?;
            assert!(active.feed(vec![0]).is_err());
            assert!(active.page(2).unwrap_err().contains("order"));
            assert!(active.page(3)?.is_empty());
            assert!(!active.page(4)?.is_empty());
            active.feed(PICTURE.to_vec())?;
            assert!(active.page(5).unwrap_err().contains("order"));
            active.finish()
        })
        .unwrap();
        let copy = copy.unwrap();
        let found: Vec<_> = (1..=4).map(|n| texts(&copy, n)).collect();
        assert_eq!(
            found,
            [vec!["width301"], vec![], vec!["width303"], vec!["width675"]]
        );
        assert_eq!((summary.added, summary.existing), (3, vec![2]));
    }

    #[test]
    fn a_page_that_fails_stops_the_job() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("fail-303"), "").unwrap();
        let active = start(dir.path(), &[Scan; 6]);
        let error = soon(move || {
            let error = read(&active, 6, &[]).unwrap_err();
            active.abort();
            error
        });
        assert!(error.starts_with("Page 3 "), "{error}");

        // The window has moved on when a drawn page turns out to be bad.
        let dir = tempfile::tempdir().unwrap();
        let active = start(dir.path(), &[Drawn, Scan]);
        let result = soon(move || read(&active, 2, b"not a picture").and(active.finish()));
        assert!(result.is_err());
    }

    #[test]
    fn cancelling_stops_every_worker() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("slow"), "").unwrap();
        let active = start(dir.path(), &[Scan; 6]);
        let waiting = Arc::clone(&active);
        let page = std::thread::spawn(move || waiting.page(1));
        while fs::read_dir(dir.path().join("busy")).unwrap().count() == 0 {
            std::thread::sleep(Duration::from_millis(5));
        }
        let begun = Instant::now();
        let stopped = Arc::clone(&active);
        soon(move || stopped.abort());
        assert!(begun.elapsed() < Duration::from_secs(5));
        assert_eq!(page.join().unwrap().unwrap_err(), "Cancelled");
        assert_eq!(active.page(2).unwrap_err(), "Cancelled");
        assert!(active.finish().is_err());
        assert_eq!(active.state.lock().unwrap().in_flight, 0);
    }
}
