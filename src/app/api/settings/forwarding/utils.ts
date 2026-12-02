import { updateForwardingEmailSchema } from "@/lib/validators";
import type { UpdateForwardingEmailInput } from "./types";

export function parseUpdateForwardingEmailBody(body: unknown): UpdateForwardingEmailInput {
	return updateForwardingEmailSchema.parse(body);
}
