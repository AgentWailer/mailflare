export type AttachmentRiskLevel = "ok" | "warning" | "blocked";

/** Why a file is flagged; the interface words it (`attachment.risk.reason.<code>`). */
export type AttachmentRiskCode =
	| "hidden-characters"
	| "runs-code"
	| "macros"
	| "container"
	| "archive"
	| "double-extension"
	| "declared-program"
	| "archive-unchecked"
	| "archive-too-large"
	| "archive-encrypted";

export type AttachmentRiskReason = {
	code: AttachmentRiskCode;
	/** The extension the reason is about, without the dot. */
	extension?: string;
	/** For a file found inside an archive: its path there. */
	inside?: string;
};

export type AttachmentRisk = { level: AttachmentRiskLevel; reasons: AttachmentRiskReason[] };
