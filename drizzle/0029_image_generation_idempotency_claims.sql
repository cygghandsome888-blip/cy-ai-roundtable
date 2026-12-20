CREATE TABLE image_generation_claims (
  claim_key TEXT PRIMARY KEY,
  anchor_message_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL,
  model_name TEXT NOT NULL DEFAULT '',
  prompt_hash TEXT NOT NULL DEFAULT '',
  prompt_chars INTEGER NOT NULL DEFAULT 0,
  intent TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'claimed',
  result_blob_key TEXT,
  result_filename TEXT NOT NULL DEFAULT '',
  result_mime_type TEXT NOT NULL DEFAULT '',
  result_content TEXT NOT NULL DEFAULT '',
  result_usage TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX image_generation_claims_anchor_idx ON image_generation_claims (anchor_message_id, member_id);
