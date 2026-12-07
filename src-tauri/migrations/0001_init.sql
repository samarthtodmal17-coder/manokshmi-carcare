-- Manokshmi CarCare: one table holds every record (jobs, invoices, customers, ...).
-- NEVER edit this file after release. A schema change is a NEW file 0002_*.sql
-- plus a new Migration entry in src/main.rs.
CREATE TABLE IF NOT EXISTS records (
  store      TEXT NOT NULL,
  id         TEXT NOT NULL,
  json       TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (store, id)
);
