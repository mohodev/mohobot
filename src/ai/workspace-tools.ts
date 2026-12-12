/**
 * Agent file tools rooted at the run's managed chat workspace
 * (core/chat-workspace.ts). These are the write side of the
 * dashboard's read-only WorkspaceFilesPanel: a webchat run whose
 * session belongs to a project can create/edit files there, and the
 * panel lists/previews/downloads exactly what was written.
 *
 * Guardrails are the read surface's, by construction (same core
 * functions): workspace-relative paths only, traversal/symlink/
 * credential-shaped names refused, size caps, and the root is the
 * owner-scoped managed directory resolved by chat-runs -- never a
 * model-chosen host path. Results carry relative paths only; the
 * host root never reaches the model.
 *
 * Offered only when the run carries a workspace
 * (`requiresWorkspace`) and the bot's `ai.tools` switch is on, like
 * every other chat tool; project-less and gateway runs see no
 * change. MCP/plugin tools keep their own roots: an external MCP
 * server process cannot be re-rooted per run, so only these
 * built-in file tools are workspace-scoped.
 */
import {
  listWorkspaceDirectory, readWorkspaceTextFile, writeWorkspaceFile,
} from '../core/chat-workspace.js';
import type { ChatTool, ChatToolContext } from './tools.js';

function workspaceOf(context: ChatToolContext) {
  // executeToolCall already refuses requiresWorkspace tools without
  // a workspace; this keeps direct handler calls honest too.
  if (!context?.workspace) throw new Error('当前会话未关联项目工作区');
  return context.workspace;
}

function stringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string') throw new Error(`参数 ${name} 必须是字符串`);
  return value;
}

export function workspaceChatTools(): ChatTool[] {
  return [
    {
      policyKey: 'builtin:workspace_write_file',
      requiresWorkspace: true,
      definition: {
        type: 'function',
        function: {
          name: 'workspace_write_file',
          description: '把文本写入当前项目工作区的文件（新建或覆盖，父目录自动创建）。path 是工作区内相对路径，如 notes/plan.md；不能使用绝对路径、.. 或凭据类文件名。用户要求保存/生成文件、代码、文档到项目时使用。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '工作区内相对路径' },
              content: { type: 'string', description: '文件完整文本内容（覆盖已有内容）' },
            },
            required: ['path', 'content'],
          },
        },
      },
      handler: async (args, context) => {
        const workspace = workspaceOf(context);
        const written = await writeWorkspaceFile(
          workspace.root, stringArg(args, 'path'), stringArg(args, 'content'),
        );
        return { ok: true, path: written.path, size: written.size };
      },
    },
    {
      policyKey: 'builtin:workspace_read_file',
      requiresWorkspace: true,
      definition: {
        type: 'function',
        function: {
          name: 'workspace_read_file',
          description: '读取当前项目工作区内的文本文件。path 是工作区内相对路径。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '工作区内相对路径' },
            },
            required: ['path'],
          },
        },
      },
      handler: async (args, context) => {
        const workspace = workspaceOf(context);
        const read = await readWorkspaceTextFile(workspace.root, stringArg(args, 'path'));
        return { path: read.path, content: read.content, size: read.size };
      },
    },
    {
      policyKey: 'builtin:workspace_list_files',
      requiresWorkspace: true,
      definition: {
        type: 'function',
        function: {
          name: 'workspace_list_files',
          description: '列出当前项目工作区某个目录（一层）的文件与子目录。path 省略或为空表示工作区根目录。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '工作区内相对目录路径，可省略' },
            },
          },
        },
      },
      handler: async (args, context) => {
        const workspace = workspaceOf(context);
        const raw = args.path === undefined ? '' : stringArg(args, 'path');
        const listed = await listWorkspaceDirectory(workspace.root, raw);
        return {
          path: listed.path,
          truncated: listed.truncated,
          entries: listed.entries.map((entry) => ({
            name: entry.name, path: entry.path, type: entry.type, size: entry.size,
          })),
        };
      },
    },
  ];
}
