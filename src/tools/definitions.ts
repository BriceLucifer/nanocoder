import type { ChatCompletionTool } from "openai/resources/chat/completions";

export const tools: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List project files that match a glob pattern. Returns paths relative to the project root.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Glob pattern. Default: **/*",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a UTF-8 text file with line numbers. Use offset and limit for large files.",
      parameters: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "Path relative to the project root.",
          },
          offset: {
            type: "number",
            description: "First line to read. Default: 1.",
          },
          limit: {
            type: "number",
            description: "Maximum lines to return. Default: 500.",
          },
        },
        required: ["file_path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_text",
      description:
        "Search text inside project files. Supports literal text or a regular expression.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Text or regular expression to find.",
          },
          pattern: {
            type: "string",
            description: "Glob of files to search. Default: **/*",
          },
          regex: {
            type: "boolean",
            description: "Treat query as a regular expression. Default: false.",
          },
          case_sensitive: {
            type: "boolean",
            description: "Use case-sensitive matching. Default: true.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create a text file or completely replace one. Returns a unified diff.",
      parameters: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "Path relative to the project root.",
          },
          content: {
            type: "string",
            description: "Complete new file content.",
          },
        },
        required: ["file_path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace one exact, unique piece of text in a file. Returns a unified diff.",
      parameters: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "Path relative to the project root.",
          },
          old_text: {
            type: "string",
            description:
              "Exact text to replace. It must appear exactly once.",
          },
          new_text: {
            type: "string",
            description: "Replacement text.",
          },
        },
        required: ["file_path", "old_text", "new_text"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a shell command in the current project directory. The user must approve it. Dangerous commands are blocked.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Shell command to run.",
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "task",
      description:
        "Run a focused sub-agent with isolated conversation context. Use it for a bounded investigation or implementation task.",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "A complete task with the expected result and relevant constraints.",
          },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
    },
  },
];

export function toolsWithoutSubagent(): ChatCompletionTool[] {
  return tools.filter(function (tool) {
    return (
      tool.type !== "function" ||
      tool.function.name !== "task"
    );
  });
}
