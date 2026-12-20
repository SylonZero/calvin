CREATE TABLE `memories` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`project_id` text,
	`text` text NOT NULL,
	`source_kind` text DEFAULT 'turn' NOT NULL,
	`source_ref` text,
	`valid_from` text NOT NULL,
	`valid_to` text,
	`superseded_by` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memories_scope_idx` ON `memories` (`scope`, `project_id`);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS session_search USING fts5(text, kind UNINDEXED, ref UNINDEXED, at UNINDEXED);
