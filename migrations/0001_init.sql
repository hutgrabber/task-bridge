-- Initial schema. Never edit this file after it has been applied; add 0002_... instead.

CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,
  seq             INTEGER NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('todo','event','bill','tracking')),
  status          TEXT NOT NULL CHECK (status IN ('not_started','in_progress','waiting','done','canceled'))
                  DEFAULT 'not_started',
  area            TEXT CHECK (area IN ('work','mentoring','bills','home','shopping','travel','blog','learning','personal')),
  account         TEXT NOT NULL CHECK (account IN ('personal','work')) DEFAULT 'personal',
  priority        TEXT CHECK (priority IN ('high','medium','low')),
  due_at          TEXT,
  due_has_time    INTEGER NOT NULL DEFAULT 0,
  do_at           TEXT,
  do_has_time     INTEGER NOT NULL DEFAULT 0,
  event_end_at    TEXT,
  waiting_on      TEXT,
  needs_attention INTEGER NOT NULL DEFAULT 0,
  notes           TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT '[]',
  source_ref      TEXT,
  added_by        TEXT NOT NULL CHECK (added_by IN ('sparsh','claude')),
  user_locked     INTEGER NOT NULL DEFAULT 0,
  completed_at    TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_due ON tasks(due_at);
CREATE UNIQUE INDEX idx_tasks_source_ref ON tasks(source_ref) WHERE source_ref IS NOT NULL;

CREATE TABLE task_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  changes    TEXT NOT NULL
);
CREATE INDEX idx_events_task ON task_events(task_id);
