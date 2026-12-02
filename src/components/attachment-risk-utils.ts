import type { AttachmentRiskReason } from "@/lib/email/attachment-risk-types";
import type { TranslationKey } from "@/lib/i18n/types";
import type { Translator } from "@/lib/i18n/utils";

/** One reason in the reader's language; a file found inside an archive is named first. */
export function describeRiskReason(t: Translator, reason: AttachmentRiskReason): string {
	const text = t(`attachment.risk.reason.${reason.code}` as TranslationKey, { extension: reason.extension ?? "" });
	return reason.inside ? t("attachment.risk.inside", { name: reason.inside, reason: text }) : text;
}
