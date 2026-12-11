/**
 * Codex V2 hierarchical agent path (`/root`, `/root/task_a`, `/root/task_a/task_b`).
 */

export const ROOT_AGENT_PATH = "/root";

const SEGMENT_RE = /^[a-z0-9_]+$/;

export function validateTaskNameSegment(segment: string): string {
	if (!segment) {
		throw new Error("task_name must not be empty");
	}
	if (!SEGMENT_RE.test(segment)) {
		throw new Error(
			`Invalid task_name "${segment}": use only lowercase letters, digits, and underscores (a-z, 0-9, _)`,
		);
	}
	if (segment === "root") {
		throw new Error('task_name "root" is reserved');
	}
	return segment;
}

export function validateAbsoluteAgentPath(raw: string): string {
	if (!raw) {
		throw new Error("agent path must not be empty");
	}
	if (raw === ROOT_AGENT_PATH) return ROOT_AGENT_PATH;
	if (!raw.startsWith(`${ROOT_AGENT_PATH}/`)) {
		throw new Error(`Invalid agent path "${raw}": absolute paths must be "/root" or start with "/root/"`);
	}
	if (raw.endsWith("/")) {
		throw new Error(`Invalid agent path "${raw}": trailing slash is not allowed`);
	}
	const rest = raw.slice(`${ROOT_AGENT_PATH}/`.length).split("/");
	const validated = rest.map((seg) => validateTaskNameSegment(seg));
	return `${ROOT_AGENT_PATH}/${validated.join("/")}`;
}

export function joinChildAgentPath(parentPath: string, taskName: string): string {
	const validParent = validateAbsoluteAgentPath(parentPath);
	const validSegment = validateTaskNameSegment(taskName);
	return `${validParent}/${validSegment}`;
}

export function resolveAgentReference(callerPath: string, reference: string): string {
	if (!reference) {
		throw new Error("target agent path must not be empty");
	}
	if (reference === ROOT_AGENT_PATH || reference.startsWith("/")) {
		return validateAbsoluteAgentPath(reference);
	}
	if (reference.endsWith("/")) {
		throw new Error(`Invalid agent reference "${reference}": trailing slash is not allowed`);
	}
	const validCaller = validateAbsoluteAgentPath(callerPath);
	const segments = reference.split("/").map((seg) => validateTaskNameSegment(seg));
	return `${validCaller}/${segments.join("/")}`;
}

/**
 * Resolve an optional `list_agents` `path_prefix` relative to `callerPath`.
 * Always validates even when the agent tree is empty.
 */
export function resolvePathPrefix(callerPath: string, prefix: string | undefined): string | undefined {
	if (prefix === undefined) return undefined;
	if (!prefix) {
		throw new Error("path_prefix must not be empty when provided");
	}
	return resolveAgentReference(callerPath, prefix);
}

export function parentAgentPath(path: string): string | undefined {
	const valid = validateAbsoluteAgentPath(path);
	if (valid === ROOT_AGENT_PATH) return undefined;
	const idx = valid.lastIndexOf("/");
	return idx <= 0 ? undefined : valid.slice(0, idx);
}

export function agentDepth(path: string): number {
	const valid = validateAbsoluteAgentPath(path);
	if (valid === ROOT_AGENT_PATH) return 0;
	return valid.slice(`${ROOT_AGENT_PATH}/`.length).split("/").length;
}

export function matchesResolvedPrefix(path: string, resolvedPrefix: string | undefined): boolean {
	if (!resolvedPrefix) return true;
	return path === resolvedPrefix || path.startsWith(`${resolvedPrefix}/`);
}
