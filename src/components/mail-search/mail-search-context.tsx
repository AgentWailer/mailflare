"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { MailSearchContextValue } from "./types";

const MailSearchContext = createContext<MailSearchContextValue | null>(null);

export function useMailSearch() {
	const ctx = useContext(MailSearchContext);
	if (!ctx) throw new Error("useMailSearch must be used within MailSearchProvider");
	return ctx;
}

const SEARCH_DEBOUNCE_MS = 250;
/**
 * A single character is not searched while typing: as a word it still matches a large part of a
 * mailbox (a lone "f" about 27,000 of 74,000 messages), which keeps D1 busy for every other request.
 */
const MIN_SEARCH_LENGTH = 2;

export function MailSearchProvider({ children }: { children: ReactNode }) {
	// `input` follows every keystroke; `query` is what lists fetch with, and
	// trails it slightly so a typed word costs one request instead of one per letter.
	const [input, setInput] = useState("");
	const [query, setQuery] = useState("");

	useEffect(() => {
		// Clearing the box should empty the list at once; typing waits for a pause.
		const searched = Array.from(input.trim()).length >= MIN_SEARCH_LENGTH;
		const delay = searched ? SEARCH_DEBOUNCE_MS : 0;
		const timer = setTimeout(() => setQuery(searched ? input : ""), delay);
		return () => clearTimeout(timer);
	}, [input]);

	return (
		<MailSearchContext.Provider value={{ query, input, setQuery: setInput }}>
			{children}
		</MailSearchContext.Provider>
	);
}
