"use client";

import { useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ReauthDialogProps } from "./reauth-types";

/** Asks for the password, and the authenticator code when two-factor sign-in is on, before a security change. */
export function ReauthDialog({ prompt, onSubmit, onCancel }: ReauthDialogProps) {
	const { t } = useLanguage();
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [seenAttempt, setSeenAttempt] = useState(prompt.attempt);
	// A refused attempt clears what was typed, so the next one starts fresh.
	if (prompt.attempt !== seenAttempt) {
		setSeenAttempt(prompt.attempt);
		if (prompt.failure === "reauth_failed") {
			setPassword("");
			setCode("");
		}
	}

	function submit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		// React passes submit events up through the portal; the form that opened the dialog must not see this one.
		event.stopPropagation();
		if (prompt.busy || !password) return;
		onSubmit({ password, ...(prompt.totpRequired ? { code } : {}) });
	}

	return (
		<Dialog open onOpenChange={(open) => { if (!open && !prompt.busy) onCancel(); }}>
			<DialogContent className="max-h-[calc(100vh-4rem)] overflow-y-auto sm:max-w-[440px]">
				<form onSubmit={submit} className="space-y-4">
					<DialogHeader>
						<DialogTitle>{t("reauth.title")}</DialogTitle>
						<DialogDescription>{t(prompt.totpRequired ? "reauth.descriptionWithCode" : "reauth.description")}</DialogDescription>
					</DialogHeader>
					<div className="space-y-2">
						<Label htmlFor="reauth-password">{t("common.password")}</Label>
						<Input id="reauth-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required autoFocus />
					</div>
					{prompt.totpRequired && (
						<div className="space-y-2">
							<Label htmlFor="reauth-code">{t("reauth.code")}</Label>
							<Input id="reauth-code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)} placeholder="123 456" required />
							<p className="text-xs text-neutral-500">{t("reauth.codeHint")}</p>
						</div>
					)}
					{prompt.failure && (
						<p role="alert" className="text-sm text-red-600">
							{t(prompt.failure === "reauth_rate_limited" ? "reauth.rateLimited" : "reauth.failed")}
						</p>
					)}
					<div className="flex justify-end gap-2">
						<Button type="button" variant="outline" onClick={onCancel} disabled={prompt.busy}>{t("common.cancel")}</Button>
						<Button type="submit" disabled={prompt.busy || !password || (prompt.totpRequired && !code.trim())}>
							{prompt.busy ? t("mfa.checking") : t("reauth.confirm")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
