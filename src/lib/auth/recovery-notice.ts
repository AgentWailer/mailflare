import { getBranding } from "@/lib/branding/service";
import { sendSystemEmail } from "@/lib/email/system-mail";
import { safeErrorCategory } from "@/lib/security/logging";
import { escapeHtml } from "./password-reset-utils";

/**
 * Tells the previous recovery address that it no longer receives reset links, so a change made
 * with a stolen session (and the password) does not go unnoticed. Best effort: the change has
 * already been saved, and a failure to send is logged without the addresses.
 */
export async function notifyPreviousRecoveryAddress(
	env: CloudflareEnv,
	account: { email: string; previousResetEmail: string | null; nextResetEmail: string | null },
): Promise<void> {
	const previous = account.previousResetEmail?.trim();
	if (!previous || previous.toLowerCase() === account.nextResetEmail?.trim().toLowerCase()) return;
	try {
		const { appName } = await getBranding(env);
		const what = account.nextResetEmail ? "was changed to another address" : "was removed";
		const lines = [
			`The recovery address of ${account.email} on ${appName} ${what}.`,
			`Password reset links for this account are no longer sent to ${previous}.`,
			"",
			"If you did not make this change, sign in, change your password and set the recovery address again.",
		];
		const sent = await sendSystemEmail(env, {
			to: previous,
			subject: `Your ${appName} recovery address was changed`,
			text: lines.join("\n"),
			html: lines.filter(Boolean).map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
		});
		if (!sent) console.warn("Recovery address changed but no domain can send mail; previous address not told");
	} catch (error) {
		console.error("Recovery address change notice failed", { error: safeErrorCategory(error) });
	}
}
