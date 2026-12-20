ALTER TABLE members ADD COLUMN model_options TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE members ADD COLUMN selected_model TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE members ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE members ADD COLUMN merged_into_id INTEGER;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN target_models TEXT NOT NULL DEFAULT '{}';
