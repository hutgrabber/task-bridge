-- Daily budget for unauthenticated OAuth endpoints that cost a Workers KV write
-- (security review finding 2, decision D20). One row per bucket per Chicago calendar day.
CREATE TABLE oauth_budget (
  bucket TEXT NOT NULL,
  day    TEXT NOT NULL,
  count  INTEGER NOT NULL,
  PRIMARY KEY (bucket, day)
);
