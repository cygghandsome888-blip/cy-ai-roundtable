ALTER TABLE members ADD COLUMN identity_doc TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE members ADD COLUMN identity_doc_is_default INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN identity_doc_updated_at INTEGER;
