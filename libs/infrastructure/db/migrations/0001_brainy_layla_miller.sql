CREATE TABLE `foreman_events` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`fired_at` text,
	`snoozed_until` text,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
