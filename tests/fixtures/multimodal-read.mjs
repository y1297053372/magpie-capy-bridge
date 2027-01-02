// Claude Code 2.1.358 的读图声明摘录。保留全部可选参数，避免误用纯路径签名。
export const claudeRead = {
  name: "Read",
  description: "Reads a file from the local filesystem. Reads images (PNG, JPG, …) and presents them visually.",
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" },
      pages: { type: "string" }, allow_large: { type: "boolean" },
    },
    required: ["file_path"], additionalProperties: false,
  },
};

// OpenCode 2.7.0 内置 read 说明摘录。真机 tool_use 的路径字段为 path。
export const openCodeRead = {
  name: "read",
  description: "Read the contents of a file or directory. Supports text files, images, and PDFs. Use offset and limit to read large files or directories in sections.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } },
    required: ["path"],
  },
};

// OpenCode 2.7.0 在 Chat 边界实测的单次及并行结构。只替换文件名、编号和图像数据。
export function namedImageReturn(files) {
  return {
    model: "test",
    messages: [
      { role: "system", content: "Read files." },
      { role: "user", content: "Which colors?" },
      { role: "assistant", content: null, tool_calls: files.map(({ id, path }) => ({
        id, type: "function", function: { name: "read", arguments: JSON.stringify({ path }) },
      })) },
      ...files.map(({ id, path }) => ({
        role: "tool", tool_call_id: id, content: `Image read successfully: ${path} [image/png]`,
      })),
      { role: "user", content: files.flatMap(({ path, data }) => [
        { type: "text", text: path },
        { type: "image_url", image_url: { url: "data:image/png;base64," + data } },
      ]) },
    ],
  };
}
