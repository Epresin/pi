/**
 * EPI-only RPC command, response, and event types for background tasks and child session inspection.
 * Kept separate from `rpc-types.ts` to minimize upstream merge surface.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "../../core/session-manager.ts";
import type { BackgroundTaskInfo } from "../../core/tasks/session-tasks.ts";
import type { JsonAgentSessionEvent } from "../json-event.ts";

export type RpcTaskCommand =
	| { id?: string; type: "subscribe_background_tasks"; enabled: boolean }
	| { id?: string; type: "get_background_tasks" }
	| { id?: string; type: "get_task_transcript"; taskId: string; receiptId: string }
	| { id?: string; type: "cancel_background_task"; taskId: string; receiptId: string };

export type RpcTaskResponse =
	| {
			id?: string;
			type: "response";
			command: "subscribe_background_tasks";
			success: true;
			data: { enabled: boolean; sessionId: string; tasks: BackgroundTaskInfo[]; hasPendingWork: boolean };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_background_tasks";
			success: true;
			data: { sessionId: string; tasks: BackgroundTaskInfo[]; hasPendingWork: boolean };
	  }
	| {
			id?: string;
			type: "response";
			command: "get_task_transcript";
			success: true;
			data: {
				sessionId: string;
				taskId: string;
				receiptId: string;
				entries: readonly SessionEntry[];
				runStartIndex: number;
				streamingMessage?: AgentMessage;
			};
	  }
	| {
			id?: string;
			type: "response";
			command: "cancel_background_task";
			success: true;
			data: { cancelled: boolean };
	  };

export type RpcTaskEvent =
	| {
			type: "background_tasks_changed";
			sessionId: string;
			tasks: BackgroundTaskInfo[];
			hasPendingWork: boolean;
	  }
	| {
			type: "subsession_snapshot";
			sessionId: string;
			taskId: string;
			receiptId: string;
			entries: readonly SessionEntry[];
			runStartIndex: number;
			streamingMessage?: AgentMessage;
	  }
	| {
			type: "subsession_event";
			sessionId: string;
			taskId: string;
			receiptId: string;
			event: JsonAgentSessionEvent;
	  };
