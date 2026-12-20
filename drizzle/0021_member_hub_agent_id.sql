ALTER TABLE members ADD COLUMN hub_agent_id INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX members_hub_agent_id_unique ON members (hub_agent_id) WHERE hub_agent_id IS NOT NULL;
