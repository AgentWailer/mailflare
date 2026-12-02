"use client";

import { useLanguage } from "@/components/language-provider";
import type { AttachmentRisk } from "@/lib/email/attachment-risk-types";
import { describeRiskReason } from "./attachment-risk-utils";

/** Why a file is flagged, and the agreement that unlocks its download. Loaded only for a flagged file. */
export default function AttachmentRiskNotice({ risk, checking, acknowledged, onAcknowledgedChange }: {
	risk: AttachmentRisk;
	checking: boolean;
	acknowledged: boolean;
	onAcknowledgedChange: (acknowledged: boolean) => void;
}) {
	const { t } = useLanguage();
	const blocked = risk.level === "blocked";
	return (
		<div role="alert" data-attachment-risk={risk.level} className={`shrink-0 border-b px-4 py-3 text-sm ${blocked ? "border-red-200 bg-red-50 text-red-900" : "border-amber-200 bg-amber-50 text-amber-900"}`}>
			<p className="font-medium">{t(blocked ? "attachment.risk.blocked" : "attachment.risk.warning")}</p>
			<ul className="mt-1 list-disc ps-5">
				{risk.reasons.map((reason) => <li key={`${reason.code}:${reason.extension ?? ""}:${reason.inside ?? ""}`}>{describeRiskReason(t, reason)}</li>)}
				{checking && <li>{t("attachment.risk.checking")}</li>}
			</ul>
			<label className="mt-2 flex min-h-11 items-center gap-2">
				<input type="checkbox" className="h-4 w-4" checked={acknowledged} disabled={checking} onChange={(event) => onAcknowledgedChange(event.target.checked)} />
				{t("attachment.risk.acknowledge")}
			</label>
		</div>
	);
}
