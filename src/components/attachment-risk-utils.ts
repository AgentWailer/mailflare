import type { AttachmentRisk, AttachmentRiskReason } from "@/lib/email/attachment-risk-types";
import type { TranslationKey } from "@/lib/i18n/types";
import type { Translator } from "@/lib/i18n/utils";

/** One reason in the reader's language; a file found inside an archive is named first. */
export function describeRiskReason(t: Translator, reason: AttachmentRiskReason): string {
	const text = t(`attachment.risk.reason.${reason.code}` as TranslationKey, { extension: reason.extension ?? "" });
	return reason.inside ? t("attachment.risk.inside", { name: reason.inside, reason: text }) : text;
}

export function isFlagged(risk: AttachmentRisk | null | undefined): risk is AttachmentRisk {
	return !!risk && risk.level !== "ok";
}

/** Whether opening the file should also read the archive's contents (`?risk=1`). */
export function needsArchiveCheck(risk: AttachmentRisk | null | undefined): boolean {
	return !!risk?.reasons.some((reason) => reason.code === "archive");
}
