ALTER TABLE sessions ADD COLUMN model_selections TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN sender_model TEXT NOT NULL DEFAULT '';
