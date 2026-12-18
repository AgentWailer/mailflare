"use client";

import { Suspense } from "react";
import { lazyWithReload } from "@/lib/lazy-with-reload";

const InboxThreadingSettings = lazyWithReload(() => import("./inbox-threading-settings").then(module => module.InboxThreadingSettings));
const LabelVisibilitySettings = lazyWithReload(() => import("./label-visibility-settings").then(module => module.LabelVisibilitySettings));
const PushNotificationSettings = lazyWithReload(() => import("./push-notification-settings").then(module => module.PushNotificationSettings));
const BrowserNotificationSettings = lazyWithReload(() => import("./browser-notification-settings").then(module => module.BrowserNotificationSettings));
const RecipientAddressSettings = lazyWithReload(() => import("./recipient-address-settings").then(module => module.RecipientAddressSettings));
const InboxShortcutsSettings = lazyWithReload(() => import("./inbox-shortcuts-settings").then(module => module.InboxShortcutsSettings));
const ExternalContentSettings = lazyWithReload(() => import("./external-content-settings").then(module => module.ExternalContentSettings));
const MailSortingSettings = lazyWithReload(() => import("./mail-sorting-settings").then(module => module.MailSortingSettings));
const SpamFilterSettings = lazyWithReload(() => import("./spam-filter-settings").then(module => module.SpamFilterSettings));
const PaperlessSettings = lazyWithReload(() => import("./paperless-settings").then(module => module.PaperlessSettings));
const TrashRetentionSettings = lazyWithReload(() => import("./trash-retention-settings").then(module => module.TrashRetentionSettings));
const MailboxAutoReplyForm = lazyWithReload(() => import("./mailbox-auto-reply-form").then(module => module.MailboxAutoReplyForm));

const sections = {
	threading: <InboxThreadingSettings />,
	labels: <LabelVisibilitySettings embedded />,
	notifications: <PushNotificationSettings />,
	browserNotifications: <BrowserNotificationSettings />,
	addresses: <RecipientAddressSettings />,
	shortcuts: <InboxShortcutsSettings />,
	external: <ExternalContentSettings />,
	sorting: <MailSortingSettings />,
	spam: <SpamFilterSettings />,
	paperless: <PaperlessSettings />,
	cleanup: <TrashRetentionSettings />,
	autoReply: <MailboxAutoReplyForm />,
};

/** Mounted by SettingsSection only on first expansion; visited forms stay mounted. */
export function DeferredInboxSettings({ section }: { section: keyof typeof sections }) {
	return <Suspense fallback={null}>{sections[section]}</Suspense>;
}
