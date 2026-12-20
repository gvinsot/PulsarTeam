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

const string = (description: string): JsonSchema => ({ type: 'string', description });
const integer = (description: string): JsonSchema => ({ type: 'integer', description });

const tool = (name: string, description: string, parameters: JsonSchema): NativeToolDefinition => ({
  type: 'function',
  function: { name, description, parameters },
});

export const NATIVE_TOOL_DEFINITIONS: NativeToolDefinition[] = [
  tool(
    'read_file',
    'Read a text file from the current project. Paths are relative to the project root. ' +
      'Output is numbered like `cat -n`: each line is prefixed with its line number and a tab. ' +
      'These numbers are NOT part of the file: never include them in edit_file old_string/new_string or write_file content. ' +
      'Files over 500 lines are truncated; the marker tells you the start_line to read next.',
    object(
      {
        path: string('Relative file path.'),
        start_line: integer('Optional 1-indexed first line.'),
        end_line: integer('Optional 1-indexed last line.'),
      },
      ['path']
    )
  ),
  tool(
    'edit_file',
    'Replace an exact string in an existing file. PREFER THIS over write_file to modify a file: ' +
      'it sends only the changed part and cannot lose the end of a long file. ' +
      'old_string must match the file exactly (whitespace and indentation included, no read_file line numbers) ' +
      'and be unique: include enough surrounding lines, or set replace_all to change every occurrence. ' +
      'Read the file first. Returns a unified diff of the change.',
    object(
      {
        path: string('Relative file path.'),
        old_string: string('Exact text to replace. Must not be empty.'),
        new_string: string('Replacement text (must differ from old_string). Empty to delete.'),
        replace_all: {
          type: 'boolean',
          description:
            'Replace every occurrence instead of requiring a unique match. Default false.',
        },
      },
      ['path', 'old_string', 'new_string']
    )
  ),
  tool(
    'write_file',
    'Create a new file, or replace a file entirely. To modify part of an existing file, use edit_file instead. Read a file before replacing it.',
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
    'Search the contents of project files (ripgrep; .gitignore is honoured, node_modules and .git are skipped). Returns `./path:line:text` lines (context lines use `-`), sorted by path. The result says when it was truncated.',
    object(
      {
        query: string('Regex to find (Rust/PCRE-like syntax), or literal text with regex=false.'),
        pattern: string(
          'Optional file-name glob, for example *.ts or *.{js,jsx}. Default: all files.'
        ),
        regex: {
          type: 'boolean',
          description: 'Treat query as a regex (default true). Set false for literal text.',
        },
        case_sensitive: {
          type: 'boolean',
          description: 'Match case exactly (default false: case-insensitive).',
        },
        context_lines: integer('Lines of context before and after each match (0-10, default 0).'),
        files_only: {
          type: 'boolean',
          description: 'Only list the paths of matching files (default false).',
        },
        max_results: integer(
          'Maximum matches (or files with files_only) to return (default 100, max 500).'
        ),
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
    'Run a shell command in the current project directory (or `cwd`). The result starts with `exit_code=N` (0 = success, non-zero = the command failed, even when it printed output) and the JSON carries `exit_code` and `truncated` (output capped at 10,000 chars). Always check exit_code before assuming a build or test passed.',
    object(
      {
        command: string('Shell command to run.'),
        timeout_s: integer(
          'Optional timeout in seconds for a foreground command (default 300, max 1800). On timeout the command is killed and an error is returned.'
        ),
        background: {
          type: 'boolean',
          description:
            'Run in the background (dev server, long test suite) and return a command_id immediately. Poll with read_output, stop with kill. Background commands are killed when the task ends.',
        },
        cwd: string(
          'Optional working directory relative to the project root (e.g. "frontend"). ".." and absolute paths are refused.'
        ),
      },
      ['command']
    )
  ),
  tool(
    'read_output',
    'Read the output of a background command started with run_command(background: true). Returns its state (running/exited), exit_code once exited, and next_offset: pass it as `since` on the next call to get only new output.',
    object(
      {
        command_id: string('command_id returned by run_command.'),
        since: integer('Byte offset to read from (next_offset of the previous call). Default 0.'),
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
    'Write your plan for the current task as a checklist. Each call REPLACES the whole list, so always send every item with its current status. ' +
      'Use it at the start of any multi-step task, then again whenever a step starts or finishes (keep one step in_progress). ' +
      'The plan is shown in your system prompt on every turn of this task, even after the conversation is compacted, so it is how you remember what is done. ' +
      'Send an empty list to clear it.',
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
        task_id: string('Task ID.'),
        status: string('Target workflow column ID.'),
        comment: string(
          "Completion summary, added to the task's comment thread (kept separate from the description)."
        ),
        commits: string('Optional pushed commits, formatted as hash:message entries.'),
      },
      ['task_id']
    )
  ),
  tool(
    'move_task_to_board',
    'Move a task to another board.',
    object({ task_id: string('Task ID.'), board_id: string('Target board ID.') }, [
      'task_id',
      'board_id',
    ])
  ),
  tool('delete_task', 'Soft-delete a task.', object({ task_id: string('Task ID.') }, ['task_id'])),
  tool('list_boards', 'List boards and their workflow columns.', object({})),
  tool(
    'list_tasks',
    'List tasks, optionally filtered by status and board.',
    object({
      status: string('Optional workflow column ID.'),
      board_id: string('Optional board ID.'),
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
  tool(
    'search_skill',
    'Search reusable agent skills.',
    object({ query: string('Search query.') }, ['query'])
  ),
  tool(
    'create_skill',
    'Create a reusable agent skill.',
    object(
      {
        name: string('Skill name.'),
        description: string('Short description.'),
        category: string('Skill category.'),
        instructions: string('Skill instructions.'),
        mcp_server_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'MCP server IDs used by the skill.',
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
        name: string('Optional new name.'),
        description: string('Optional new description.'),
        category: string('Optional new category.'),
        instructions: string('Optional new instructions.'),
        mcp_server_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional MCP server IDs.',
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
    object(
      { agent_name: string('Name of the target agent.'), question: string('Question to ask.') },
      ['agent_name', 'question']
    )
  ),
];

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
