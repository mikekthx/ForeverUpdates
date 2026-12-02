-- Alert edits: where each alert was posted, held corrections, and pending edits. Run once, before deploying.
CREATE TABLE IF NOT EXISTS alert_messages (
    alert_id    TEXT NOT NULL,              -- the alert's event id
    webhook_id  TEXT NOT NULL,              -- '' for the owner's channel, else webhooks.id
    message_id  TEXT NOT NULL,
    channel_id  TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   -- when it was delivered
    PRIMARY KEY (alert_id, webhook_id)
);
CREATE INDEX IF NOT EXISTS idx_alert_messages_created ON alert_messages (created_at);
CREATE TABLE IF NOT EXISTS corrections (
    event_id    TEXT PRIMARY KEY,           -- the held edit event
    doc_key     TEXT NOT NULL,
    added       TEXT NOT NULL,              -- JSON array of {line, section}
    removed     TEXT NOT NULL,              -- JSON array of {line, section}
    old_title   TEXT,                       -- a title change to judge: both set
    new_title   TEXT,
    state       TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'done' | 'expired'
    attempts    INTEGER NOT NULL DEFAULT 0,      -- answers that weren't usable
    claimed_at  TEXT,
    nudged_at   TEXT,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_corrections_doc ON corrections (doc_key, state, created_at);
CREATE TABLE IF NOT EXISTS alert_edits (
    id          TEXT PRIMARY KEY,           -- '<alert id>|<correction event id>'
    alert_id    TEXT NOT NULL,
    notes       TEXT NOT NULL,              -- JSON array of Edit texts gathered in the window
    state       TEXT NOT NULL DEFAULT 'pending', -- 'pending' (collecting) | 'sending' (frozen) | 'sent' | 'failed'
    owner_state TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'sent' | 'skipped' | 'failed'
    due_at      TEXT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    claimed_at  TEXT,
    nudged_at   TEXT,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_edits_open ON alert_edits (alert_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS idx_alert_edits_due ON alert_edits (state, due_at);
CREATE INDEX IF NOT EXISTS idx_events_dup ON events (duplicate_of) WHERE duplicate_of IS NOT NULL;
ALTER TABLE documents ADD COLUMN listing_title TEXT;
