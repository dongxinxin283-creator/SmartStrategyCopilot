'use strict';
// 智策 Copilot · 数据库层（Node 24 内置 SQLite，零 npm 依赖）
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const ROWS_DIR = path.join(DATA_DIR, 'rows');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(ROWS_DIR)) fs.mkdirSync(ROWS_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, 'zhice.db');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
CREATE TABLE IF NOT EXISTS datasets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  headers TEXT NOT NULL,
  rows TEXT,
  rows_path TEXT,
  time_col TEXT,
  time_grain TEXT,
  north_star_col TEXT,
  column_meta TEXT,
  nodes TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS tree_schemes (
  id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  name TEXT,
  mode TEXT,
  north_star_col TEXT,
  nodes TEXT,
  progress_idx INTEGER,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS schemes (
  id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  tree_scheme_id TEXT,
  name TEXT,
  overrides TEXT,
  result TEXT,
  saved_at TEXT
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  name TEXT,
  markdown TEXT,
  compare TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS workspace (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active_dataset_id TEXT,
  datasets TEXT NOT NULL,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  name TEXT,
  size INTEGER,
  path TEXT,
  mime TEXT,
  uploaded_at TEXT
);
CREATE TABLE IF NOT EXISTS llm_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  vendor TEXT,
  base_url TEXT,
  api_key TEXT,
  model TEXT,
  temperature REAL,
  reasoning_effort TEXT,
  timeout_seconds INTEGER,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS analysis_runs (
  id TEXT PRIMARY KEY,
  dataset_id TEXT,
  name TEXT,
  kind TEXT,
  result_summary TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY,
  question TEXT,
  answer TEXT,
  module TEXT,
  keywords TEXT,
  source TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target TEXT,
  actor TEXT,
  detail TEXT,
  created_at TEXT
);
`);

module.exports = { db, DB_PATH, DATA_DIR, UPLOAD_DIR, ROWS_DIR };
