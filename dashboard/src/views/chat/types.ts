// Chat domain types (wire shapes of /api/v1/chat/*).

export interface ToolCall {
  id?: string;
  name?: string;
  arguments?: unknown;
  result?: unknown;
  ts?: number;
  finished_ts?: number;
  [key: string]: unknown;
}

export interface MessagePart {
  type: string;
  text?: string;
  think?: string;
  code?: string;
  message?: string;
  message_id?: string | number;
  selected_text?: string;
  callback_data?: string;
  source_message_id?: string | number;
  attachment_id?: string;
  filename?: string;
  stored_filename?: string;
  embedded_url?: string;
  embedded_file?: { url?: string; filename?: string; attachment_id?: string };
  tool_calls?: ToolCall[];
  view_metadata?: {
    name: string;
    title: string;
    description: string;
    i18n?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface ChatContent {
  type: 'user' | 'bot' | string;
  message: MessagePart[];
  reasoning?: string;
  isLoading?: boolean;
  agentStats?: Record<string, unknown>;
  refs?: unknown;
}

export interface ChatThread {
  thread_id: string;
  parent_session_id: string;
  parent_message_id: number;
  base_event_id: string;
  selected_text: string;
  created_at?: string;
  updated_at?: string;
}

export interface ChatRecord {
  id?: string | number;
  content: ChatContent;
  created_at?: string;
  sender_id?: string;
  sender_name?: string;
  turn_id?: string | null;
  context_event_id?: string | null;
  can_fork?: boolean;
  can_edit?: boolean;
  can_retry?: boolean;
  fork_unavailable_reason?: string | null;
  edit_unavailable_reason?: string | null;
  retry_unavailable_reason?: string | null;
  threads?: ChatThread[];
  [key: string]: unknown;
}

export interface ChatSession {
  session_id: string;
  display_name: string | null;
  updated_at: string;
  platform_id: string;
  creator: string;
  is_group: number;
  created_at: string;
  [key: string]: unknown;
}

export interface ChatProject {
  project_id: string;
  title: string;
  emoji?: string;
  description?: string;
  workspace_type?: 'session' | 'project' | 'custom';
  workspace_path?: string;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface SessionProjectRef {
  project_id: string;
  title: string;
  emoji?: string;
}

export type TransportMode = 'sse' | 'websocket';
