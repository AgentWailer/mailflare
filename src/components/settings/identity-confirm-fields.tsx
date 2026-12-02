"use client";

import { useEffect, useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { loadMfaStatus } from "./utils";
import type { IdentityConfirmation } from "./identity-confirm-fields-types";

/** Whether the signed-in account has two-factor sign-in on; null while that is being read. */
function useSecondFactorEnabled(): boolean | null {
	const [enabled, setEnabled] = useState<boolean | null>(null);
	useEffect(() => {
		let cancelled = false;
		// If the status cannot be read, ask for the code anyway; the server ignores it when it is not needed.
		void loadMfaStatus().then((status) => { if (!cancelled) setEnabled(status.enabled); }).catch(() => { if (!cancelled) setEnabled(true); });
		return () => { cancelled = true; };
	}, []);
	return enabled;
}

/**
 * The current password, and a code when two-factor sign-in is on, asked for
 * before creating an API key: a key outlives the session that made it.
 */
export function IdentityConfirmFields({ idPrefix, value, onChange }: { idPrefix: string; value: IdentityConfirmation; onChange: (next: IdentityConfirmation) => void }) {
	const { t } = useLanguage();
	const codeNeeded = useSecondFactorEnabled() === true;
	return (
		<fieldset className="space-y-3">
			<legend className="text-sm font-medium">{t("identityConfirm.title")}</legend>
			<p className="text-xs text-neutral-500">{codeNeeded ? t("identityConfirm.hintWithCode") : t("identityConfirm.hint")}</p>
			<div className="space-y-2">
				<Label htmlFor={`${idPrefix}-password`}>{t("common.password")}</Label>
				<Input id={`${idPrefix}-password`} type="password" autoComplete="current-password" value={value.password} onChange={(event) => onChange({ ...value, password: event.target.value })} required />
			</div>
			{codeNeeded && (
				<div className="space-y-2">
					<Label htmlFor={`${idPrefix}-code`}>{t("mfa.code")}</Label>
					<Input id={`${idPrefix}-code`} inputMode="numeric" autoComplete="one-time-code" value={value.code} onChange={(event) => onChange({ ...value, code: event.target.value })} placeholder="123 456" required />
				</div>
			)}
		</fieldset>
	);
}
