"use client";

import { Suspense, type ComponentProps } from "react";
import { lazyWithReload } from "@/lib/lazy-with-reload";

const ProfileForm = lazyWithReload(() => import("./profile-form").then(module => module.ProfileForm));
const ForwardingEmailForm = lazyWithReload(() => import("./forwarding-email-form").then(module => module.ForwardingEmailForm));
const MailboxSignatureForm = lazyWithReload(() => import("./mailbox-signature-form").then(module => module.MailboxSignatureForm));
const TimeZoneForm = lazyWithReload(() => import("./time-zone-form").then(module => module.TimeZoneForm));
const MailLinkSettings = lazyWithReload(() => import("./mail-link-settings").then(module => module.MailLinkSettings));
const UndoSendSettings = lazyWithReload(() => import("./undo-send-settings").then(module => module.UndoSendSettings));
const WritingPreferencesSettings = lazyWithReload(() => import("./writing-preferences-settings").then(module => module.WritingPreferencesSettings));

export function DeferredProfileForm(props: ComponentProps<typeof ProfileForm>) {
	return <Suspense fallback={null}><ProfileForm {...props} /></Suspense>;
}
export function DeferredForwardingEmailForm(props: ComponentProps<typeof ForwardingEmailForm>) {
	return <Suspense fallback={null}><ForwardingEmailForm {...props} /></Suspense>;
}
export function DeferredMailboxSignatureForm() {
	return <Suspense fallback={null}><MailboxSignatureForm /></Suspense>;
}
export function DeferredTimeZoneForm(props: ComponentProps<typeof TimeZoneForm>) {
	return <Suspense fallback={null}><TimeZoneForm {...props} /></Suspense>;
}

export function DeferredWritingPreferencesSettings() {
	return <Suspense fallback={null}><WritingPreferencesSettings /></Suspense>;
}

export function DeferredUndoSendSettings() {
	return <Suspense fallback={null}><UndoSendSettings /></Suspense>;
}

export function DeferredMailLinkSettings() {
	return <Suspense fallback={null}><MailLinkSettings /></Suspense>;
}
