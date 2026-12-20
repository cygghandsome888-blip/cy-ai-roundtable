CREATE TABLE hub_config (
  id integer PRIMARY KEY,
  base_url text NOT NULL DEFAULT '',
  username text NOT NULL DEFAULT 'admin',
  password_cipher text,
  password_iv text,
  enc_key text,
  jwt text,
  jwt_expires_at integer,
  general_channel_id integer,
  last_error text,
  last_ok_at integer,
  last_sync_at integer,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE hub_dispatches (
  id integer PRIMARY KEY AUTOINCREMENT,
  user_message_id integer NOT NULL,
  session_id integer NOT NULL,
  member_id integer NOT NULL,
  hub_agent_id integer NOT NULL,
  hub_channel_id integer NOT NULL,
  hub_message_id integer NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  error text,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE approvals ADD COLUMN hub_interaction_id integer;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN hub_task_id integer;
