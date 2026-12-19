CREATE TABLE IF NOT EXISTS items (
 id TEXT PRIMARY KEY, kind TEXT, status TEXT, r2_key TEXT, mime TEXT, prompt TEXT, model TEXT,
 model_name TEXT, provider TEXT, aspect TEXT, width INTEGER, height INTEGER, cost_usd REAL,
 cost_known INTEGER, parent_id TEXT, job_id TEXT, error TEXT, meta_json TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS firms(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, disclaimer TEXT, created_at TEXT);
