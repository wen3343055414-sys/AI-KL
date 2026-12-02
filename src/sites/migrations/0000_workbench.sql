CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  email TEXT COLLATE NOCASE UNIQUE,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  legacy INTEGER NOT NULL CHECK (legacy IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX users_one_legacy ON users (legacy) WHERE legacy = 1;
--> statement-breakpoint
CREATE TABLE user_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX user_sessions_expiry ON user_sessions (expires_at);
--> statement-breakpoint
CREATE INDEX user_sessions_user ON user_sessions (user_id);
--> statement-breakpoint
CREATE TABLE workspaces (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  write_id TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE workspace_parts (
  user_id INTEGER NOT NULL REFERENCES workspaces (user_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (user_id, position)
);
--> statement-breakpoint
CREATE TABLE auth_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX auth_attempts_expiry ON auth_attempts (expires_at);
