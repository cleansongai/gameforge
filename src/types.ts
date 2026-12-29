export type Phase = "gdd" | "planning" | "production" | "complete";
export type SessionStatus =
  | "idle" // waiting for the user to say something
  | "running" // the CoS or a sub-agent is working
  | "awaiting_approval" // a gate needs the Director's yes/no
  | "paused" // stopped by the user or by the budget cap
  | "checkpointed" // stopped by EMERGENCY CHECKPOINT; safe to close
  | "error";
export type Autonomy = "supervised" | "semi" | "full";

export type GddStatus = "empty" | "draft" | "approved";
export interface GddSection {
  key: string;
  title: string;
  guidance: string;
  content: string;
  status: GddStatus;
}

export type TaskStatus = "pending" | "in_progress" | "done" | "failed" | "blocked";
export interface Task {
  id: string;
  title: string;
  milestone: string;
  role: string; // roster role id
  brief: string;
  deps: string[];
  status: TaskStatus;
  attempts: number;
  report?: string;
  filesTouched?: string[];
  /** The CoS's direction for the current run, when Claude Code runs the specialist. */
  instructions?: string;
  note?: string;
}

export interface Milestone {
  id: string;
  name: string;
  goal: string;
  status: "planned" | "active" | "review" | "done";
}

export interface ChatEntry {
  id: string;
  from: "user" | "cos" | "system";
  text: string;
  ts: string;
}

export interface PendingApproval {
  gate: "gdd" | "plan" | "milestone" | "delegation" | "budget";
  title: string;
  summary: string;
  milestoneId?: string;
  // The CoS assistant turn that asked for approval is already in the history;
  // these are the tool results for that turn, held until the Director answers.
  toolUseId: string;
  heldResults: HeldToolResult[];
}

export interface HeldToolResult {
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  calls: number;
}

export interface SessionSettings {
  autonomy: Autonomy;
  budgetUsd: number; // hard stop; the session pauses when spend reaches it
  cosModel: string;
  agentModel: string;
  cosEffort: "low" | "medium" | "high" | "xhigh" | "max";
  agentEffort: "low" | "medium" | "high" | "xhigh" | "max";
  maxParallelAgents: number;
}

export interface SessionState {
  id: string;
  owner: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  phase: Phase;
  status: SessionStatus;
  statusDetail?: string;
  gddSource: "interview" | "upload" | null;
  gdd: GddSection[];
  milestones: Milestone[];
  tasks: Task[];
  chat: ChatEntry[];
  pendingApproval: PendingApproval | null;
  queuedUserMessages: string[];
  settings: SessionSettings;
  usage: Usage;
  /** File name under uploads/ when the Director brought their own GDD. */
  uploadedGdd?: string;
  /** Claude Code worked on this session since the in-app Chief of Staff last did. */
  externalWork?: boolean;
  lastCheckpoint?: { at: string; dir: string; reason: string; wasRunning: boolean };
}

export interface ActivityEvent {
  ts: string;
  actor: string; // "CoS" or a role title
  kind: "info" | "tool" | "delegate" | "report" | "error" | "checkpoint" | "approval";
  text: string;
  taskId?: string;
}
