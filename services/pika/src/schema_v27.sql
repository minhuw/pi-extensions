-- Schema version 27: chatroom handles (see `docs/RELAY.md`). One short first name per session, given when it first
-- becomes a member of a room and unique ignoring case. A row is never deleted, also not with its room or session, so no
-- other session gets the name. Not derived: `pika reindex` leaves it alone, so no reindex.
CREATE TABLE relay_handles (
    handle TEXT PRIMARY KEY COLLATE NOCASE,
    session_id TEXT NOT NULL UNIQUE,
    assigned_at INTEGER NOT NULL
) WITHOUT ROWID;
