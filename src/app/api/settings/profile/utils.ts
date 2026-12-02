import { updateProfileSchema } from "@/lib/validators";
import type { UpdateProfileInput } from "./types";

export function parseUpdateProfileBody(body: unknown): UpdateProfileInput {
	return updateProfileSchema.parse(body);
}
