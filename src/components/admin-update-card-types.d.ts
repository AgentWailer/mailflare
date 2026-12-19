export interface UpdateConfigurationItem {
	configured: boolean;
	name: "GITHUB_UPDATE_REPO" | "GITHUB_UPDATE_TOKEN";
}

export interface UpdateStatusResponse {
	manualOnly?: boolean;
	available?: boolean;
	/** FILES_ORIGIN is set, so large files can go as download links. */
	filesOriginConfigured?: boolean;
	configuration?: UpdateConfigurationItem[];
	configured?: boolean;
	currentVersion?: string;
	error?: string;
	repository?: string;
	targetVersion?: string;
}

export interface UpdateWorkflowResponse {
	error?: string;
	ok?: boolean;
	ref?: string;
	repository?: string;
	runUrl?: string;
	workflowRunId?: number;
}

export interface MigrationStatusResponse {
	applied?: string[];
	error?: string;
	pending: string[];
	ready: boolean;
	unknown: string[];
}
