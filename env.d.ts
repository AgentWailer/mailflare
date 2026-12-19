interface CloudflareEnv {
	DB: D1Database;
	EMAIL: SendEmail;
	BUCKET: R2Bucket;
	/** Private rescue store, deliberately separate from the live object store. */
	RESCUE_BUCKET?: R2Bucket;
	INBOUND_QUEUE: Queue<import("./src/lib/email/inbound").InboundQueueMessage>;
	AGENT_QUEUE?: Queue<{ kind: "agent.draft" | "import.mbox" | "import.sort" | "messages.bulk" | "mail.content-audit" | "paperless.document" | "database.backup"; jobId: string } | { kind: "gmail.sent-sync"; connectionId: string }>;
	AI?: Ai;
	AI_MODEL?: string;
	AI_BASE_URL?: string;
	AI_API_KEY?: string;
	// The outbound queue also carries webhook retries so that scheduled redelivery needs no extra binding.
	OUTBOUND_QUEUE: Queue<
		| import("./src/lib/email/send").OutboundQueueMessage
		| import("./src/lib/email/webhooks").WebhookRetryMessage
	>;
	ASSETS: Fetcher;
	IMAGES: ImagesBinding;
	WORKER_SELF_REFERENCE: Fetcher;
	REALTIME: DurableObjectNamespace<
		import("./src/lib/realtime/hub").RealtimeHub
	>;
	LOGIN_RATE_LIMIT?: RateLimit;
	AGENT_RATE_LIMIT?: RateLimit;
	/** Per-address limit on the public files host; absent in the Node runtime, which then has no limit. */
	FILES_RATE_LIMIT?: RateLimit;
	/**
	 * Backblaze B2 storage. When all four are set, B2 replaces the R2 binding for raw mail, attachments, Drive,
	 * avatars, branding and backups. B2_ENDPOINT is the S3-compatible host, e.g. s3.us-west-004.backblazeb2.com.
	 */
	B2_KEY_ID?: string;
	B2_APPLICATION_KEY?: string;
	B2_BUCKET?: string;
	B2_ENDPOINT?: string;
	/**
	 * AWS S3 storage, used when B2 is not configured. Credentials fall back to AWS_ACCESS_KEY_ID /
	 * AWS_SECRET_ACCESS_KEY (read from the environment), so an existing SES key can serve both.
	 */
	S3_BUCKET?: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID?: string;
	S3_SECRET_ACCESS_KEY?: string;
	/** Cloudflare Managed OAuth user assertions; issuer/audience must match the protected MCP application. */
	MCP_ACCESS_ISSUER?: string;
	MCP_ACCESS_AUDIENCE?: string;
	/** Audience of the Access application in front of the app's routes, when it is not the MCP one. */
	APP_ACCESS_AUDIENCE?: string;
	/** Apple's push service for the iOS app: the .p8 key's text, its id, the team and the app's bundle id. */
	APNS_KEY?: string;
	APNS_KEY_ID?: string;
	APNS_TEAM_ID?: string;
	APNS_BUNDLE_ID?: string;
	CF_TOKEN?: string;
	GMAIL_OAUTH_CLIENT_ID?: string;
	GMAIL_OAUTH_CLIENT_SECRET?: string;
	GMAIL_OAUTH_REDIRECT_URI?: string;
	/** Base64-encoded 32-byte AES key; keep stable to resume encrypted Google connections. */
	GMAIL_IMPORT_ENCRYPTION_KEY?: string;
	/** Base64 32-byte AES-GCM key for Paperless API credentials. Keep stable across deploys/restores. */
	PAPERLESS_ENCRYPTION_KEY?: string;
	CF_API_KEY?: string;
	CF_EMAIL?: string;
	TURNSTILE_SECRET_KEY?: string;
	GITHUB_UPDATE_TOKEN?: string;
	GITHUB_UPDATE_REF?: string;
	GITHUB_UPDATE_REPO?: string;
	/** "node" when served by the self-hosted runtime in server/; unset on Workers. */
	MAILFLARE_RUNTIME?: "node";
	/** Shared secret the Cloudflare email relay signs inbound webhooks with (self-hosted only). */
	INBOUND_WEBHOOK_SECRET?: string;
	/** Cloudflare account id, needed for the Email Sending REST API off Workers. */
	CF_ACCOUNT_ID?: string;
	/** Public origin of this install (https://mail.example.com) when it sits behind a proxy. */
	APP_URL?: string;
	/** Public origin of the download host for large files (https://files.example.com). Without it, links are off. */
	FILES_ORIGIN?: string;
	/** VAPID public key (uncompressed P-256 point, URL-safe base64) for Web Push. */
	VAPID_PUBLIC_KEY?: string;
	/** VAPID private scalar (URL-safe base64). Keep this secret. */
	VAPID_PRIVATE_KEY?: string;
	/** Contact URI for VAPID, e.g. mailto:admin@example.com or https://mail.example.com. */
	VAPID_SUBJECT?: string;
}
