ALTER TABLE `message_attachments` ADD `delivery` text DEFAULT 'attached' NOT NULL;
--> statement-breakpoint
CREATE TABLE `shared_links` (
	`id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`message_id` text NOT NULL,
	`created_by` text NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `shared_links_token_unique` ON `shared_links` (`token`);
--> statement-breakpoint
CREATE UNIQUE INDEX `shared_links_message_id_unique` ON `shared_links` (`message_id`);
--> statement-breakpoint
CREATE INDEX `shared_links_expires_idx` ON `shared_links` (`expires_at`);
--> statement-breakpoint
CREATE TABLE `shared_link_files` (
	`link_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`download_count` integer DEFAULT 0 NOT NULL,
	`last_downloaded_at` integer,
	PRIMARY KEY(`link_id`, `attachment_id`),
	FOREIGN KEY (`link_id`) REFERENCES `shared_links`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `message_attachments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `shared_link_files_attachment_idx` ON `shared_link_files` (`attachment_id`);
--> statement-breakpoint
CREATE TABLE `message_linked_files` (
	`message_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`kind` text DEFAULT 'forward' NOT NULL,
	`via_message_id` text,
	`prior_kind` text,
	PRIMARY KEY(`message_id`, `attachment_id`),
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `message_attachments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`via_message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `message_linked_files_attachment_idx` ON `message_linked_files` (`attachment_id`);
--> statement-breakpoint
CREATE INDEX `message_linked_files_via_idx` ON `message_linked_files` (`via_message_id`);
--> statement-breakpoint
CREATE TABLE `attachment_uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`size` integer NOT NULL,
	`r2_key` text NOT NULL,
	`upload_id` text NOT NULL,
	`part_size` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `attachment_uploads_r2_key_unique` ON `attachment_uploads` (`r2_key`);
--> statement-breakpoint
CREATE INDEX `attachment_uploads_message_idx` ON `attachment_uploads` (`message_id`);
--> statement-breakpoint
CREATE INDEX `attachment_uploads_updated_idx` ON `attachment_uploads` (`updated_at`);
--> statement-breakpoint
CREATE TABLE `attachment_upload_parts` (
	`upload_id` text NOT NULL,
	`part_number` integer NOT NULL,
	`etag` text NOT NULL,
	PRIMARY KEY(`upload_id`, `part_number`),
	FOREIGN KEY (`upload_id`) REFERENCES `attachment_uploads`(`id`) ON UPDATE no action ON DELETE cascade
);
