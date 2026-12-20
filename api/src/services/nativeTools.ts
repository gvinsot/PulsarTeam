/**
 * Native function tools exposed to every direct chat provider. This is the
 * canonical contract for the in-house chat path: providers receive these JSON
 * schemas, and the execution layer receives the normalized positional shape it
 * already understands.
 */

export interface NativeToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  error?: string;
}

export interface ExecutionToolCall {
  id: string;
  tool: string;
  args: string[];
  nativeArguments: Record<string, unknown>;
  error?: string;
}

type JsonSchema = Record<string, unknown>;

interface NativeToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
}

const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

const string = (description?: string): JsonSchema =>
  description ? { type: 'string', description } : { type: 'string' };
const integer = (description: string): JsonSchema => ({ type: 'integer', description });

const tool = (name: string, description: string, parameters: JsonSchema): NativeToolDefinition => ({
  type: 'function',
  function: { name, description, parameters },
});

export const NATIVE_TOOL_DEFINITIONS: NativeToolDefinition[] = [
  tool(
    'read_file',
    'Read project text (1-based lines). Exclude line numbers and tabs added by cat -n from edits and writes. After 500 lines, follow the next start_line marker.',
    object(
      {
        path: string('Relative file path.'),
        start_line: integer('First line.'),
        end_line: integer('Last line.'),
      },
      ['path']
    )
  ),
  tool(
    'edit_file',
    'PREFER THIS over write_file for edits. Read first. Match whitespace exactly, omit line numbers and include enough context for a unique match. Returns a unified diff.',
    object(
      {
        path: string('Relative file path.'),
        old_string: string('Exact text to replace. Must not be empty.'),
        new_string: string('Replacement text (must differ from old_string). Empty to delete.'),
        replace_all: {
          type: 'boolean',
          description: 'Replace all matches (default false).',
        },
      },
      ['path', 'old_string', 'new_string']
    )
  ),
  tool(
    'write_file',
    'Create or fully replace a file. Read first before replacing. For partial changes use edit_file instead.',
    object({ path: string('Relative file path.'), content: string('Complete file contents.') }, [
      'path',
      'content',
    ])
  ),
  tool(
    'append_file',
    'Append text to a file in the current project.',
    object({ path: string('Relative file path.'), content: string('Text to append.') }, [
      'path',
      'content',
    ])
  ),
  tool(
    'list_dir',
    'List files and directories below a project-relative path.',
    object({ path: string('Relative directory path. Defaults to the project root.') })
  ),
  tool(
    'search_files',
    'Search project text with ripgrep. Honors .gitignore, skips node_modules and .git. Returns sorted ./path:line:text with truncation notice.',
    object(
      {
        query: string('Rust regex or literal.'),
        pattern: string('File glob, e.g. *.{js,jsx} (default all).'),
        regex: {
          type: 'boolean',
          description: 'Default true. False for literal text.',
        },
        case_sensitive: {
          type: 'boolean',
          description: 'Default false.',
        },
        context_lines: integer('Lines each side (0-10, default 0).'),
        files_only: {
          type: 'boolean',
          description: 'Paths only (default false).',
        },
        max_results: integer('Matches or files (default 100, max 500).'),
      },
      ['query']
    )
  ),
  tool(
    'glob',
    'Find files by name. Returns project-relative paths, most recently modified first (max 200); .gitignore is honoured, node_modules and .git are skipped.',
    object(
      {
        pattern: string(
          'Glob, for example *.test.ts, src/**/*.tsx or **/package.json. Without a "/" it matches the file name at any depth.'
        ),
        path: string('Optional directory to search in, relative to the project root.'),
      },
      ['pattern']
    )
  ),
  tool(
    'run_command',
    'Run a shell command in the project. Always check exit_code (0 succeeds) and truncated (10,000 character limit).',
    object(
      {
        command: string(),
        timeout_s: integer(
          'Kill foreground command after this many seconds (default 300, max 1800).'
        ),
        background: {
          type: 'boolean',
          description:
            'Return command_id immediately. Poll with read_output. Stops on kill or task end.',
        },
        cwd: string('Project-relative directory. No ".." or absolute paths.'),
      },
      ['command']
    )
  ),
  tool(
    'read_output',
    'Poll a background command for output, state, exit_code and next_offset.',
    object(
      {
        command_id: string('command_id returned by run_command.'),
        since: integer('Previous next_offset in bytes (default 0).'),
      },
      ['command_id']
    )
  ),
  tool(
    'kill',
    'Stop a background command (and every process it started) by its command_id.',
    object({ command_id: string('command_id returned by run_command.') }, ['command_id'])
  ),
  tool(
    'todo_write',
    'Replace the entire persistent checklist at multi-step task start and each step change. Keep one step in_progress. Send [] to clear.',
    object(
      {
        items: {
          type: 'array',
          description: 'The complete plan, in order.',
          items: object(
            {
              content: string('What the step does, in one short sentence.'),
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done'],
                description: 'Step status.',
              },
            },
            ['content', 'status']
          ),
        },
      },
      ['items']
    )
  ),
  tool('list_my_tasks', "List this agent's current tasks and their statuses.", object({})),
  tool(
    'update_task',
    'Move a task to a workflow column and/or finish it with a summary. Provide at least one of status, comment, or commits.',
    object(
      {
        task_id: string(),
        status: string('Target workflow column ID.'),
        comment: string('Completion summary in the comment thread.'),
        commits: string('Optional pushed commits, formatted as hash:message entries.'),
      },
      ['task_id']
    )
  ),
  tool(
    'move_task_to_board',
    'Move a task to another board.',
    object({ task_id: string(), board_id: string('Target board ID.') }, ['task_id', 'board_id'])
  ),
  tool('delete_task', 'Soft-delete a task.', object({ task_id: string() }, ['task_id'])),
  tool('list_boards', 'List boards and their workflow columns.', object({})),
  tool(
    'list_tasks',
    'List tasks, optionally filtered by status and board.',
    object({
      status: string('Optional workflow column ID.'),
      board_id: string(),
    })
  ),
  tool('list_projects', 'List projects available to this agent.', object({})),
  tool('check_status', "Get this agent's detailed status and task counts.", object({})),
  tool(
    'report_error',
    'Report a blocking problem to the manager.',
    object({ description: string('Clear description of the blocking problem.') }, ['description'])
  ),
  tool(
    'mcp_call',
    'Call a tool exposed by an MCP server enabled for this agent. Use actual argument values, never an input schema.',
    object(
      {
        server: string('Enabled MCP server name.'),
        tool: string('Tool name exposed by that MCP server.'),
        arguments: {
          type: 'object',
          description: 'Arguments accepted by the MCP tool.',
          additionalProperties: true,
        },
      },
      ['server', 'tool', 'arguments']
    )
  ),
  tool(
    'load_skill',
    "Load an assigned skill's instructions and MCP tool signatures before using its tools.",
    object({ id: string('Skill ID from Available Skills.') }, ['id'])
  ),
  tool('search_skill', 'Search reusable agent skills.', object({ query: string() }, ['query'])),
  tool(
    'create_skill',
    'Create a reusable agent skill.',
    object(
      {
        name: string(),
        description: string('Short summary.'),
        category: string(),
        instructions: string(),
        mcp_server_ids: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      ['name', 'instructions']
    )
  ),
  tool(
    'update_skill',
    'Update a reusable agent skill.',
    object(
      {
        id: string('Skill ID.'),
        name: string(),
        description: string(),
        category: string(),
        instructions: string(),
        mcp_server_ids: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      ['id']
    )
  ),
  tool(
    'delete_skill',
    'Delete a reusable agent skill.',
    object({ id: string('Skill ID.') }, ['id'])
  ),
  tool(
    'ask_agent',
    'Ask another enabled agent a concise question. Only available when direct agent access is enabled.',
    object({ agent_name: string(), question: string() }, ['agent_name', 'question'])
  ),
];

const eagerTools = NATIVE_TOOL_DEFINITIONS.filter(t => t.function.name !== 'load_skill');

/** The sandbox request and Prompt Inspector must use the same schema set. */
export function nativeToolsForChat(lazySkills: boolean) {
  return lazySkills ? NATIVE_TOOL_DEFINITIONS : eagerTools;
}

function asString(value: unknown): string {
  if (value == null) return '';
  return typeof value === 'string' ? value : String(value);
}

function json(value: unknown): string {
  return JSON.stringify(value ?? {});
}

/** Convert the provider-neutral named arguments into the existing executor shape. */
export function toExecutionToolCall(call: NativeToolCall): ExecutionToolCall {
  const a = call.arguments || {};
  const pick = (...names: string[]) => {
    for (const name of names) {
      if (a[name] !== undefined) return a[name];
    }
    return undefined;
  };

  let args: string[];
  switch (call.name) {
    case 'read_file':
      args = [
        asString(pick('path', 'file', 'filename')),
        asString(pick('start_line', 'startLine')),
        asString(pick('end_line', 'endLine')),
      ];
      break;
    case 'write_file':
    case 'append_file':
      args = [asString(pick('path', 'file')), asString(pick('content'))];
      break;
    case 'edit_file':
      args = [
        asString(pick('path', 'file', 'file_path', 'filename')),
        asString(pick('old_string', 'oldString', 'old')),
        asString(pick('new_string', 'newString', 'new')),
        asString(pick('replace_all', 'replaceAll')),
      ];
      break;
    case 'list_dir':
      args = [asString(pick('path', 'directory', 'dir')) || '.'];
      break;
    case 'search_files':
      args = [
        asString(pick('pattern', 'glob', 'include')) || '*',
        asString(pick('query', 'search', 'regex_pattern')),
        asString(pick('regex', 'is_regex')),
        asString(pick('case_sensitive', 'caseSensitive')),
        asString(pick('context_lines', 'contextLines', 'context')),
        asString(pick('files_only', 'filesOnly')),
        asString(pick('max_results', 'maxResults', 'limit')),
      ];
      break;
    case 'glob':
      args = [asString(pick('pattern', 'glob')), asString(pick('path', 'directory', 'dir'))];
      break;
    case 'run_command':
      args = [
        asString(pick('command', 'cmd')),
        asString(pick('timeout_s', 'timeout')),
        asString(pick('background')),
        asString(pick('cwd', 'workdir')),
      ];
      break;
    case 'read_output':
      args = [asString(pick('command_id', 'commandId', 'id')), asString(pick('since', 'offset'))];
      break;
    case 'kill':
      args = [asString(pick('command_id', 'commandId', 'id'))];
      break;
    case 'update_task':
      args = [
        asString(pick('task_id', 'taskId', 'id')),
        asString(pick('status')),
        asString(pick('comment', 'details', 'message')),
        asString(pick('commits')),
      ];
      break;
    case 'move_task_to_board':
      args = [asString(pick('task_id', 'taskId', 'id')), asString(pick('board_id', 'boardId'))];
      break;
    case 'delete_task':
      args = [asString(pick('task_id', 'taskId', 'id'))];
      break;
    case 'list_tasks':
      args = [asString(pick('status')), asString(pick('board_id', 'boardId'))];
      break;
    case 'report_error':
      args = [asString(pick('description', 'message', 'error'))];
      break;
    case 'mcp_call':
      args = [
        asString(pick('server', 'server_name', 'serverName')),
        asString(pick('tool', 'tool_name', 'toolName')),
      ];
      break;
    case 'search_skill':
      args = [asString(pick('query', 'search', 'keyword'))];
      break;
    case 'create_skill':
      args = [
        asString(pick('name')),
        json({
          description: pick('description') || '',
          category: pick('category') || 'general',
          instructions: pick('instructions') || '',
          mcpServerIds: pick('mcp_server_ids', 'mcpServerIds') || [],
        }),
      ];
      break;
    case 'update_skill':
      args = [
        asString(pick('id')),
        json({
          name: pick('name'),
          description: pick('description'),
          category: pick('category'),
          instructions: pick('instructions'),
          mcpServerIds: pick('mcp_server_ids', 'mcpServerIds'),
        }),
      ];
      break;
    case 'load_skill':
    case 'delete_skill':
      args = [asString(pick('id'))];
      break;
    case 'ask_agent':
      args = [asString(pick('agent_name', 'agentName')), asString(pick('question'))];
      break;
    default:
      args = [];
      break;
  }

  return {
    id: call.id,
    tool: call.name,
    args,
    nativeArguments: a,
    ...(call.error ? { error: call.error } : {}),
  };
}

export function toAnthropicTools(tools: NativeToolDefinition[]): any[] {
  return tools.map(({ function: fn }) => ({
    name: fn.name,
    description: fn.description,
    input_schema: fn.parameters,
  }));
}
