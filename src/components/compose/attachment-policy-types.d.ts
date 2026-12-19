export interface ComposeAttachmentPolicy {
	maxMb: number;
	cloudThresholdBytes: number;
	/** Large files can go as download links (FILES_ORIGIN is set). Missing means off. */
	linksEnabled?: boolean;
	linkFileMaxBytes?: number;
	linkMessageMaxBytes?: number;
	/** Files larger than this are uploaded into the draft as soon as they are added. */
	uploadThresholdBytes?: number;
}
