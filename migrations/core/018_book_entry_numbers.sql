-- Book-local entry numbers ("Entry #N"): each book counts its own entries.
-- Supersedes the tenant-wide counter in 017, which stays on disk for replay.
CREATE TABLE IF NOT EXISTS core.book_entry_counters (
    book_key TEXT PRIMARY KEY,
    last_number BIGINT NOT NULL CHECK (last_number > 0)
);
