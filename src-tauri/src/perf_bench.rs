use std::path::Path;
use std::time::Instant;

fn time<T>(label: &str, n: usize, mut work: impl FnMut() -> T) {
    let mut samples = Vec::new();
    for _ in 0..n {
        let start = Instant::now();
        std::hint::black_box(work());
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    println!("BENCH {label} n={n} samples={samples:.1?}");
}

#[test]
#[ignore]
fn real_data() {
    let dir = std::env::var("PANDACODE_BENCH_DIR").expect("PANDACODE_BENCH_DIR");
    let db = Path::new(&dir).join("kingcode.sqlite3");
    time("store_open", 3, || crate::storage::Store::open(&db).unwrap());
    let store = crate::storage::Store::open(&db).unwrap();
    let count = store.sessions().unwrap().len();
    time(&format!("sessions({count})"), 7, || store.sessions().unwrap().len());
    let (big, rows): (String, i64) = store
        .db
        .query_row("SELECT session_id,count(*) c FROM messages GROUP BY session_id ORDER BY c DESC LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    time(&format!("message_page_biggest({rows} msgs)"), 7, || store.message_page(&big, None).unwrap().messages.len());
    let recent: String = store.db.query_row("SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 1", [], |r| r.get(0)).unwrap();
    time("message_page_recent", 7, || store.message_page(&recent, None).unwrap().messages.len());
    time("prompt_activity_year", 3, || store.prompt_activity(crate::storage::now() - 366 * 86_400_000).unwrap().len());
    time("usage_cache_load", 3, || crate::usage_ledger::bench_load(&Path::new(&dir).join("usage-ledger-cache.sqlite3")));
}
