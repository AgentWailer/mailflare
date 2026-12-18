"use client";

import { Suspense, useCallback, useRef, useState } from "react";
import { ReauthCancelledError, ReauthRequiredError } from "@/lib/auth/reauth-client";
import type { ReauthProof } from "@/lib/auth/step-up-types";
import type { ReauthPrompt } from "./reauth-types";
import { LoadFailedDialog } from "@/components/load-failed-notice";
import { lazyWithReload } from "@/lib/lazy-with-reload";

// Loaded only when a change asks for confirmation, so the settings screens stay as light as before.
const ReauthDialog = lazyWithReload(() => import("./reauth-dialog").then(module => module.ReauthDialog), ({ onCancel }) => <LoadFailedDialog onClose={onCancel} />);

/**
 * Runs a request that may ask for the password first. `action` is called without proof; when its
 * route answers with a reauth error (thrown as `ReauthRequiredError`), the dialog asks for the
 * password (and code) and `action` is called again with them, until it succeeds or the person
 * cancels (`ReauthCancelledError`). Render `dialog` somewhere in the component.
 */
export function useReauth() {
	const [prompt, setPrompt] = useState<ReauthPrompt | null>(null);
	const promptRef = useRef<ReauthPrompt | null>(null);

	const ask = useCallback((error: ReauthRequiredError) => new Promise<ReauthProof | null>((resolve) => {
		const previous = promptRef.current;
		const next: ReauthPrompt = {
			totpRequired: error.answer.totpRequired,
			// The first ask is not a failure; a refusal while the dialog is open is.
			failure: error.answer.code === "reauth_rate_limited" ? "reauth_rate_limited" : previous ? "reauth_failed" : null,
			attempt: (previous?.attempt ?? 0) + 1,
			busy: false,
			resolve,
		};
		promptRef.current = next;
		setPrompt(next);
	}), []);

	const close = useCallback(() => {
		promptRef.current = null;
		setPrompt(null);
	}, []);

	const run = useCallback(async <T,>(action: (proof?: ReauthProof) => Promise<T>): Promise<T> => {
		let refusal: unknown;
		try {
			return await action();
		} catch (error) {
			refusal = error;
		}
		while (refusal instanceof ReauthRequiredError) {
			const proof = await ask(refusal);
			if (!proof) {
				close();
				throw new ReauthCancelledError();
			}
			try {
				const result = await action(proof);
				close();
				return result;
			} catch (error) {
				refusal = error;
			}
		}
		close();
		throw refusal;
	}, [ask, close]);

	const submit = useCallback((proof: ReauthProof) => {
		const current = promptRef.current;
		if (!current || current.busy) return;
		const busy = { ...current, busy: true };
		promptRef.current = busy;
		setPrompt(busy);
		current.resolve(proof);
	}, []);

	const cancel = useCallback(() => promptRef.current?.resolve(null), []);

	const dialog = prompt ? (
		<Suspense fallback={null}>
			<ReauthDialog prompt={prompt} onSubmit={submit} onCancel={cancel} />
		</Suspense>
	) : null;

	return { run, dialog };
}

/** True for the error a cancelled confirmation leaves behind, which needs no message. */
export function isReauthCancelled(error: unknown): boolean {
	return error instanceof ReauthCancelledError;
}
