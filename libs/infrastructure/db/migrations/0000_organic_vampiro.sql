CREATE TABLE `connector_configs` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`provider` text NOT NULL,
	`project_id` text,
	`config_json` text DEFAULT '{}' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`kind` text NOT NULL,
	`summary` text NOT NULL,
	`target_ref` text,
	`modality` text NOT NULL,
	`confirmed_at` text NOT NULL,
	`readback` text
);
--> statement-breakpoint
CREATE TABLE `harness_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`harness` text NOT NULL,
	`session_id` text NOT NULL,
	`cwd` text,
	`status` text DEFAULT 'idle' NOT NULL,
	`started_at` text NOT NULL,
	`last_seen_at` text,
	`summary` text
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`repo_path` text NOT NULL,
	`registry_connector_id` text,
	`registry_product_id` text,
	`code_host_connector_id` text,
	`code_host_repo` text,
	`active` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `ritual_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`ritual_id` text NOT NULL,
	`title` text NOT NULL,
	`step_index` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`started_at` text NOT NULL,
	`completed_at` text,
	`modality_last` text
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` text NOT NULL
);
