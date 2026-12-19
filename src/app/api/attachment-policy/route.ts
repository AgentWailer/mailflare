import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { CLOUD_ATTACHMENT_THRESHOLD_BYTES, getOutboundAttachmentMaxMb } from "@/lib/email/attachment-policy";
import { getFilesOrigin, LINK_FILE_MAX_BYTES, LINK_MESSAGE_MAX_BYTES, LINK_UPLOAD_THRESHOLD_BYTES } from "@/lib/email/large-file-policy";

export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	return Response.json({
		maxMb: await getOutboundAttachmentMaxMb(env),
		cloudThresholdBytes: CLOUD_ATTACHMENT_THRESHOLD_BYTES,
		linksEnabled: getFilesOrigin(env) !== null,
		linkFileMaxBytes: LINK_FILE_MAX_BYTES,
		linkMessageMaxBytes: LINK_MESSAGE_MAX_BYTES,
		uploadThresholdBytes: LINK_UPLOAD_THRESHOLD_BYTES,
	}, { headers: { "Cache-Control": "no-store" } });
}
