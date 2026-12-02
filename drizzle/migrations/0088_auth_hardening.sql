-- The last accepted TOTP time step: a code is accepted only once.
ALTER TABLE `users` ADD `totp_last_step` integer;
--> statement-breakpoint
-- Wrong second-factor codes per account, across challenges and addresses.
ALTER TABLE `users` ADD `mfa_failed_attempts` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `users` ADD `mfa_failure_window_started_at` integer;
--> statement-breakpoint
-- Codes tried against one login challenge; it is burnt after five.
ALTER TABLE `login_challenges` ADD `failed_attempts` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- SHA-256 of an API key. Null on keys that so far only have a bcrypt hash.
ALTER TABLE `api_keys` ADD `key_sha256` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_key_sha256_idx` ON `api_keys` (`key_sha256`);
