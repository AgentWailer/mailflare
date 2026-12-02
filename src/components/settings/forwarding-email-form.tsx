"use client";

import { useState } from "react";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ForwardingEmailFormProps } from "./types";
import { updateForwardingEmail } from "./utils";
import { isReauthCancelled, useReauth } from "@/components/reauth/use-reauth";

export function ForwardingEmailForm({ initialForwardingEmail }: ForwardingEmailFormProps) {
	const { t } = useLanguage();
	const [forwardingEmail, setForwardingEmail] = useState(initialForwardingEmail);
	const [savedForwardingEmail, setSavedForwardingEmail] = useState(initialForwardingEmail);
	const [status, setStatus] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const reauth = useReauth();

	async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setSaving(true);
		setStatus(null);
		try {
			// A new destination asks for the password (and code) first.
			const saved = await reauth.run((proof) => updateForwardingEmail(forwardingEmail, proof));
			setForwardingEmail(saved);
			setSavedForwardingEmail(saved);
			setStatus(t("common.saved"));
		} catch (error) {
			if (isReauthCancelled(error)) return;
			setStatus(error instanceof Error ? error.message : t("settings.forwarding.failed"));
		} finally {
			setSaving(false);
		}
	}

	return (
		<>
		<form onSubmit={onSubmit} className="space-y-4">
			<div className="space-y-2">
				<Label htmlFor="forwardingEmail">{t("settings.forwarding.destination")}</Label>
				<Input
					id="forwardingEmail"
					value={forwardingEmail}
					onChange={(event) => setForwardingEmail(event.target.value)}
					type="email"
					placeholder="destination@example.com"
				/>
				<p className="text-xs leading-5 text-neutral-500">
					{t("settings.forwarding.hint")}
				</p>
			</div>
			<div className="flex items-center gap-3">
				<Button type="submit" disabled={saving || forwardingEmail.trim() === savedForwardingEmail}>
					{saving ? t("common.saving") : t("settings.forwarding.save")}
				</Button>
				{status && <p className="text-sm text-neutral-500">{status}</p>}
			</div>
		</form>
		{reauth.dialog}
		</>
	);
}
