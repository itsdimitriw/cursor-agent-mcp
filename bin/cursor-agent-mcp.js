#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  existsSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const jobsDir = process.env.CURSOR_AGENT_MCP_JOBS_DIR || "/private/tmp/cursor-agent-mcp-jobs";
const locksDir = join(jobsDir, "locks");
const idempotencyDir = join(jobsDir, "idempotency");
const runnerBin = join(rootDir, "bin", "run-agent-job.js");
const agentBin = process.env.CURSOR_AGENT_BIN || "agent";
const defaultModel =
  process.env.CURSOR_AGENT_DEFAULT_MODEL || "claude-4.6-sonnet-medium-thinking";
const defaultSkill = process.env.CURSOR_AGENT_DEFAULT_SKILL || "";
const defaultSyncWaitMs = Number(process.env.CURSOR_AGENT_MCP_SYNC_WAIT_MS || 60000);
const maxSyncWaitMs = Number(process.env.CURSOR_AGENT_MCP_MAX_SYNC_WAIT_MS || 110000);
const defaultMaxRuntimeMs = Number(process.env.CURSOR_AGENT_MCP_DEFAULT_MAX_RUNTIME_MS || 1800000);

mkdirSync(jobsDir, { recursive: true });
mkdirSync(locksDir, { recursive: true });
mkdirSync(idempotencyDir, { recursive: true });

let responseFraming = "line";
let modelCache = null;

class ToolError extends Error {
  constructor(code, message, data = null) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.data = data;
  }
}

const tools = [
  {
    name: "health_check",
    description:
      "Check Cursor Agent auth, DNS/HTTPS reachability, model availability, optional restricted mode, and an optional tiny write smoke test.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string" },
        runWriteSmoke: {
          type: "boolean",
          description: "Run a tiny edit-mode smoke test in /private/tmp. Defaults to true."
        },
        restrictedMode: { type: "boolean" },
        timeoutMs: { type: "number" }
      },
      additionalProperties: false
    }
  },
  {
    name: "list_models",
    description: "List models available to the local Cursor Agent account with inferred capability metadata.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "model_capabilities",
    description: "Return inferred capability metadata for one model or all Cursor Agent models.",
    inputSchema: {
      type: "object",
      properties: { model: { type: "string" } },
      additionalProperties: false
    }
  },
  {
    name: "list_skills",
    description: "List skills discovered by Cursor Agent for a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string" },
        model: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "handoff",
    description:
      "Create a persisted Cursor Agent job. Read-only ask/plan jobs wait briefly by default; agent/edit jobs return a jobId immediately.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: jobInputSchemaProperties({ includeSync: true }),
      additionalProperties: false
    }
  },
  {
    name: "start_task",
    description:
      "Start a background Cursor Agent job and return a job id. This is the recommended path for website generation/editing.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: jobInputSchemaProperties({ includeSync: false }),
      additionalProperties: false
    }
  },
  {
    name: "list_jobs",
    description: "List recent Cursor Agent MCP jobs, including running jobs.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        status: { type: "string" },
        workspace: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "job_status",
    description:
      "Return status for a job, including elapsed time, output byte counts, expected output checks, and changed-file counts.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: { jobId: { type: "string" } },
      additionalProperties: false
    }
  },
  {
    name: "tail_job",
    description: "Read incremental stdout or stderr logs for a job using byte offsets.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
        stream: { type: "string", enum: ["stdout", "stderr"] },
        offset: { type: "number" },
        maxBytes: { type: "number" }
      },
      additionalProperties: false
    }
  },
  {
    name: "job_result",
    description:
      "Return final metadata, parsed Cursor Agent JSON from full stdout, and stdout/stderr tails.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
        maxChars: { type: "number" }
      },
      additionalProperties: false
    }
  },
  {
    name: "cancel_job",
    description: "Cancel a running Cursor Agent job and clean up its process tree.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: { jobId: { type: "string" } },
      additionalProperties: false
    }
  }
];

function jobInputSchemaProperties({ includeSync }) {
  return {
    prompt: { type: "string" },
    workspace: { type: "string" },
    model: { type: "string" },
    skill: { type: "string" },
    skillFile: {
      type: "string",
      description: "Optional SKILL.md path. Its content is injected into the prompt file."
    },
    mode: { type: "string", enum: ["ask", "plan", "agent"] },
    allowEdits: { type: "boolean" },
    isolatedWorktree: { type: "boolean" },
    worktreeName: { type: "string" },
    allowedWriteRoots: {
      type: "array",
      items: { type: "string" },
      description: "Directories Cursor Agent may modify. Defaults to workspace for edit jobs."
    },
    expectedFiles: {
      type: "array",
      items: { type: "string" },
      description: "Files that must exist when the job finishes."
    },
    requiredJsonFields: {
      description:
        "Object mapping JSON file paths to required dotted fields, an array of {file, fields}, or a JSON string in either shape.",
      oneOf: [{ type: "object" }, { type: "array" }, { type: "string" }]
    },
    postCommands: {
      type: "array",
      items: {
        type: "object",
        properties: {
          command: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          cwd: { type: "string" },
          timeoutMs: { type: "number" }
        },
        required: ["command"]
      }
    },
    allowedPostCommands: { type: "array", items: { type: "string" } },
    logPath: {
      type: "string",
      description: "Provider invocation JSONL log path. Relative paths are workspace-relative."
    },
    lockKey: { type: "string" },
    idempotencyKey: { type: "string" },
    requireThinking: { type: "boolean" },
    requiredThinkingLevel: {
      type: "string",
      enum: ["low", "medium", "high", "xhigh", "max"]
    },
    maxRuntimeMs: { type: "number" },
    restrictedMode: {
      type: "boolean",
      description: "Use an isolated Cursor data/config dir so project MCP approvals are not reused."
    },
    cleanOnFailure: { type: "boolean" },
    maxSnapshotFiles: { type: "number" },
    ...(includeSync
      ? {
          syncWaitMs: {
            type: "number",
            description:
              "How long handoff waits for completion. Agent mode defaults to 0; ask/plan defaults to 60000ms."
          }
        }
      : {})
  };
}

function respond(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message, data) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message, data } });
}

function writeMessage(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (responseFraming === "content-length") {
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
    return;
  }
  process.stdout.write(body);
  process.stdout.write("\n");
}

function textContent(text) {
  return { content: [{ type: "text", text }] };
}

function jsonContent(value) {
  return textContent(JSON.stringify(value, null, 2));
}

function requireString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function nowIso() {
  return new Date().toISOString();
}

function makeJobId() {
  return `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function safeJobId(jobId) {
  const value = requireString(jobId, "jobId");
  if (!/^[a-zA-Z0-9_.-]+$/.test(value)) throw new Error("jobId contains unsupported characters");
  return value;
}

function jobPaths(jobId) {
  const safe = safeJobId(jobId);
  return {
    meta: join(jobsDir, `${safe}.json`),
    prompt: join(jobsDir, `${safe}.prompt.md`),
    stdout: join(jobsDir, `${safe}.stdout`),
    stderr: join(jobsDir, `${safe}.stderr`),
    result: join(jobsDir, `${safe}.result.json`)
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readMeta(jobId) {
  const paths = jobPaths(jobId);
  if (!existsSync(paths.meta)) throw new Error(`Unknown jobId: ${jobId}`);
  return readJson(paths.meta);
}

function writeMeta(meta) {
  writeJson(jobPaths(meta.jobId).meta, meta);
}

function appendProviderLog(path, jobId, event, data = {}) {
  if (!path) return;
  const entry = { ts: nowIso(), jobId, event, ...data };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(entry)}\n`, { flag: "a", encoding: "utf8" });
}

function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveWorkspacePath(workspace, value, label) {
  const abs = isAbsolute(value) ? resolve(value) : resolve(workspace, value);
  if (!isInside(abs, workspace)) throw new Error(`${label} escapes workspace: ${value}`);
  return abs;
}

function resolveWorkspace(args) {
  const workspace = args.workspace ? resolve(requireString(args.workspace, "workspace")) : process.cwd();
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
    throw new Error(`workspace does not exist or is not a directory: ${workspace}`);
  }
  return workspace;
}

function validatePathList(workspace, paths, label) {
  return (paths || []).map((item) => resolveWorkspacePath(workspace, item, label));
}

function normalizeRequiredJsonFields(requiredJsonFields) {
  if (!requiredJsonFields) return [];
  let value = requiredJsonFields;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw new ToolError(
        "invalid_required_json_fields",
        "requiredJsonFields string must be valid JSON",
        { parseError: error.message }
      );
    }
  }
  if (Array.isArray(value)) return value;
  if (typeof value !== "object" || value === null) {
    throw new ToolError(
      "invalid_required_json_fields",
      "requiredJsonFields must be an object, array, or JSON string"
    );
  }
  return Object.entries(value).map(([file, fields]) => ({ file, fields }));
}

function assertContractPaths(workspace, expectedFiles, requiredJsonFields) {
  validatePathList(workspace, expectedFiles || [], "expectedFiles");
  for (const entry of normalizeRequiredJsonFields(requiredJsonFields)) {
    resolveWorkspacePath(workspace, entry.file || entry.path, "requiredJsonFields");
  }
}

function readModels({ force = false } = {}) {
  if (!force && modelCache && Date.now() - modelCache.loadedAtMs < 60000) return modelCache;
  const result = spawnSync(agentBin, ["models"], {
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 5 * 1024 * 1024
  });
  const parsed = parseModelList(result.stdout || "");
  modelCache = {
    loadedAtMs: Date.now(),
    ok: result.status === 0 && !result.error,
    status: result.status,
    error: result.error ? result.error.message : null,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    models: parsed
  };
  return modelCache;
}

function parseModelList(stdout) {
  const models = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^([a-zA-Z0-9_.-]+)\s+-\s+(.+)$/.exec(line);
    if (!match) continue;
    models.push(modelCapabilities(match[1], match[2]));
  }
  return models;
}

function modelCapabilities(id, displayName = "") {
  const text = `${id} ${displayName}`.toLowerCase();
  const contextWindowTokens = text.includes("1m") ? 1000000 : text.includes("300k") ? 300000 : null;
  const supportsThinking = text.includes("thinking");
  const level = text.includes("max")
    ? "max"
    : text.includes("xhigh") || text.includes("extra high")
      ? "xhigh"
      : text.includes("high")
        ? "high"
        : text.includes("medium")
          ? "medium"
          : text.includes("low")
            ? "low"
            : null;
  const provider = id.startsWith("claude")
    ? "anthropic"
    : id.startsWith("gpt") || id.includes("codex")
      ? "openai"
      : id.startsWith("gemini")
        ? "google"
        : id.startsWith("grok")
          ? "xai"
          : "unknown";
  return {
    id,
    displayName,
    provider,
    supportsThinking,
    thinkingLevel: supportsThinking ? level : null,
    thinkingLevelsSupported: supportsThinking && level ? [level] : [],
    contextWindowTokens,
    family: text.includes("opus") ? "opus" : text.includes("sonnet") ? "sonnet" : null
  };
}

function validateModel(model, args = {}) {
  const models = readModels();
  if (!models.ok) {
    throw new ToolError(
      "model_list_failed",
      `Unable to list Cursor Agent models: ${models.stderr || models.error || "unknown error"}`,
      { errorCategory: classifyFailureText("", models.stderr, models.error) }
    );
  }
  const match = models.models.find((item) => item.id === model);
  if (!match) {
    throw new ToolError("model_unavailable", `Model unavailable in Cursor Agent account: ${model}`, {
      requestedModel: model
    });
  }
  if (args.requireThinking && !match.supportsThinking) {
    throw new ToolError("model_capability_mismatch", `Model does not support thinking mode: ${model}`, {
      requestedModel: model,
      model: match
    });
  }
  if (args.requiredThinkingLevel && match.thinkingLevel !== args.requiredThinkingLevel) {
    throw new ToolError(
      "model_capability_mismatch",
      `Model ${model} exposes thinking level ${match.thinkingLevel || "none"}, not ${args.requiredThinkingLevel}`,
      {
        requestedModel: model,
        requiredThinkingLevel: args.requiredThinkingLevel,
        model: match
      }
    );
  }
  return match;
}

function classifyFailureText(stdout = "", stderr = "", error = "") {
  const text = `${error}\n${stdout}\n${stderr}`.toLowerCase();
  if (text.includes("enotfound") || text.includes("could not resolve host") || text.includes("dns")) return "dns";
  if (text.includes("not logged in") || text.includes("unauthorized") || text.includes("authentication")) return "auth";
  if (text.includes("rate limit") || text.includes("quota") || text.includes("usage limit")) return "quota";
  if (text.includes("unknown model") || text.includes("model") && text.includes("not available")) return "model_unavailable";
  if (text.includes("timed out") || text.includes("timeout")) return "timeout";
  return "agent_failed";
}

function buildPromptFile(args, context) {
  const prompt = requireString(args.prompt, "prompt");
  const parts = [];
  const skill = typeof args.skill === "string" && args.skill.trim() ? args.skill.trim() : defaultSkill.trim();
  if (skill) parts.push(`Use the ${skill} skill for this task.`);
  if (args.skillFile) {
    const skillPath = resolveWorkspacePath(context.workspace, args.skillFile, "skillFile");
    parts.push(`Additional skill file (${skillPath}):\n\n${readFileSync(skillPath, "utf8")}`);
  }
  parts.push("Task prompt:");
  parts.push(prompt);
  parts.push("Execution contract:");
  parts.push(`- Job id: ${context.jobId}`);
  parts.push(`- Workspace: ${context.workspace}`);
  if (context.allowedWriteRootsResolved.length) {
    parts.push("- Allowed write roots:");
    for (const root of context.allowedWriteRootsResolved) parts.push(`  - ${root}`);
  }
  if (context.expectedFiles.length) {
    parts.push("- Expected files to create or update:");
    for (const file of context.expectedFiles) parts.push(`  - ${file}`);
  }
  if (context.providerLogPath) parts.push(`- Provider invocation log: ${context.providerLogPath}`);
  parts.push("- Keep changes within the allowed write roots. Return a concise final JSON-compatible summary.");
  const content = `${parts.join("\n")}\n`;
  writeFileSync(context.promptPath, content, "utf8");
  return { promptSha256: sha256(content), promptSizeBytes: Buffer.byteLength(content) };
}

function prepareRestrictedEnv(jobId) {
  const restrictedRoot = join(jobsDir, `${jobId}.restricted-cursor`);
  const configDir = join(restrictedRoot, "config");
  const dataDir = join(restrictedRoot, "data");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(configDir, "mcp.json"), '{\n  "mcpServers": {}\n}\n', "utf8");
  return {
    env: {
      CURSOR_CONFIG_DIR: configDir,
      CURSOR_DATA_DIR: dataDir,
      CURSOR_AGENT_MCP_RESTRICTED: "1"
    },
    root: restrictedRoot,
    note:
      "Restricted mode uses isolated Cursor data/config directories so workspace MCP approvals are not reused. Cursor may still discover global MCP definitions as unapproved."
  };
}

function prepareDefaultAgentEnv(jobId) {
  const root = join(jobsDir, `${jobId}.cursor-runtime`);
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const sourceConfig = join(homedir(), ".cursor", "cli-config.json");
  if (existsSync(sourceConfig)) {
    try {
      writeFileSync(join(configDir, "cli-config.json"), readFileSync(sourceConfig, "utf8"), "utf8");
    } catch {
      // Cursor can regenerate a minimal config if copying fails.
    }
  }
  return {
    env: {
      CURSOR_CONFIG_DIR: configDir,
      CURSOR_DATA_DIR: dataDir,
      CURSOR_AGENT_MCP_JOB_ID: jobId
    },
    root,
    note:
      "Default mode uses per-job Cursor config/data directories in /private/tmp while preserving normal Cursor auth."
  };
}

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function jobIsRunning(meta) {
  return ["queued", "running"].includes(meta.status) &&
    (processAlive(meta.runnerPid) || processAlive(meta.agentPid) || !meta.runnerPid);
}

function acquireLock(lockKey, jobId, workspace) {
  if (!lockKey) return null;
  const lockPath = join(locksDir, `${sha256(lockKey)}.json`);
  if (existsSync(lockPath)) {
    try {
      const lock = readJson(lockPath);
      if (lock.jobId && existsSync(jobPaths(lock.jobId).meta)) {
        const existing = refreshJob(lock.jobId);
        if (jobIsRunning(existing)) {
          throw new ToolError(
            "lock_conflict",
            `A running job already owns lockKey ${lockKey}`,
            { existingJob: summarizeJob(existing), lockKey }
          );
        }
      }
    } catch (error) {
      if (error instanceof ToolError) throw error;
    }
    rmSync(lockPath, { force: true });
  }
  writeFileSync(lockPath, `${JSON.stringify({ jobId, lockKey, workspace, acquiredAt: nowIso() }, null, 2)}\n`, {
    flag: "wx",
    encoding: "utf8"
  });
  return lockPath;
}

function releaseLock(meta) {
  if (!meta.lockPath) return;
  try {
    unlinkSync(meta.lockPath);
  } catch {
    // Already released.
  }
}

function idempotencyPath(idempotencyKey) {
  if (!idempotencyKey) return null;
  return join(idempotencyDir, `${sha256(idempotencyKey)}.json`);
}

function findIdempotentJob(idempotencyKey) {
  const path = idempotencyPath(idempotencyKey);
  if (!path || !existsSync(path)) return null;
  try {
    const record = readJson(path);
    if (!record.jobId || !existsSync(jobPaths(record.jobId).meta)) {
      rmSync(path, { force: true });
      return null;
    }
    const meta = refreshJob(record.jobId);
    return {
      ...meta,
      idempotencyReused: true,
      idempotencyRecordPath: path
    };
  } catch {
    rmSync(path, { force: true });
    return null;
  }
}

function recordIdempotentJob(idempotencyKey, meta) {
  const path = idempotencyPath(idempotencyKey);
  if (!path) return null;
  const record = {
    idempotencyKey,
    jobId: meta.jobId,
    workspace: meta.workspace,
    model: meta.model,
    mode: meta.mode,
    createdAt: nowIso()
  };
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, {
    flag: existsSync(path) ? "w" : "wx",
    encoding: "utf8"
  });
  return path;
}

function buildAgentArgs(meta) {
  const argv = [
    "--print",
    "--trust",
    "--model",
    meta.model,
    "--output-format",
    "json",
    "--workspace",
    meta.workspace
  ];
  if (meta.mode === "ask" || meta.mode === "plan") {
    argv.push("--mode", meta.mode);
  } else if (meta.mode === "agent") {
    if (meta.isolatedWorktree) {
      argv.push("--worktree", meta.worktreeName || `cursor-agent-mcp-${meta.jobId}`);
    }
  }
  argv.push(`Read and follow the task prompt in this file: ${meta.promptPath}`);
  return argv;
}

function createJob(args, sourceTool) {
  const workspace = resolveWorkspace(args);
  const mode = args.mode || (args.allowEdits ? "agent" : "ask");
  if (!["ask", "plan", "agent"].includes(mode)) throw new Error(`Unsupported mode: ${mode}`);
  const allowEdits = args.allowEdits === true;
  if (mode === "agent" && !allowEdits) throw new Error("mode: agent requires allowEdits: true");

  const model = args.model || defaultModel;
  const modelInfo = validateModel(model, args);
  if (args.idempotencyKey) {
    const existing = findIdempotentJob(args.idempotencyKey);
    if (existing) return existing;
  }
  const jobId = makeJobId();
  const paths = jobPaths(jobId);
  const expectedFiles = args.expectedFiles || [];
  assertContractPaths(workspace, expectedFiles, args.requiredJsonFields);

  const allowedWriteRoots = allowEdits ? args.allowedWriteRoots || [workspace] : args.allowedWriteRoots || [];
  const allowedWriteRootsResolved = validatePathList(workspace, allowedWriteRoots, "allowedWriteRoots");
  if (allowEdits && allowedWriteRootsResolved.length === 0) {
    throw new Error("allowEdits requires at least one allowedWriteRoots entry");
  }

  const providerLogPath = args.logPath
    ? resolveWorkspacePath(workspace, args.logPath, "logPath")
    : join(jobsDir, `${jobId}.provider-invoke.log`);
  mkdirSync(dirname(providerLogPath), { recursive: true });

  for (const commandSpec of args.postCommands || []) {
    const cwd = resolveWorkspacePath(workspace, commandSpec.cwd || ".", "postCommands.cwd");
    if (allowEdits && !allowedWriteRootsResolved.some((root) => isInside(cwd, root))) {
      throw new Error(`post command cwd is outside allowed write roots: ${commandSpec.cwd || "."}`);
    }
  }

  const lockKey = args.lockKey || args.idempotencyKey ||
    (mode === "agent" ? `${workspace}:${allowedWriteRootsResolved.sort().join("|")}` : "");
  const lockPath = acquireLock(lockKey, jobId, workspace);
  const cursorRuntime = args.restrictedMode ? prepareRestrictedEnv(jobId) : prepareDefaultAgentEnv(jobId);
  const context = {
    jobId,
    workspace,
    promptPath: paths.prompt,
    allowedWriteRootsResolved,
    expectedFiles,
    providerLogPath
  };
  const promptInfo = buildPromptFile(args, context);
  const meta = {
    jobId,
    sourceTool,
    status: "queued",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    workspace,
    model,
    modelInfo,
    mode,
    allowEdits,
    isolatedWorktree: mode === "agent" ? args.isolatedWorktree === true : false,
    worktreeName: args.worktreeName || null,
    restrictedMode: Boolean(args.restrictedMode),
    cursorRuntimeRoot: cursorRuntime.root,
    cursorRuntimeNote: cursorRuntime.note,
    restrictedRoot: args.restrictedMode ? cursorRuntime.root : null,
    restrictedNote: args.restrictedMode ? cursorRuntime.note : null,
    promptPath: paths.prompt,
    promptSha256: promptInfo.promptSha256,
    promptSizeBytes: promptInfo.promptSizeBytes,
    stdoutPath: paths.stdout,
    stderrPath: paths.stderr,
    resultJsonPath: paths.result,
    providerLogPath,
    expectedFiles,
    requiredJsonFields: args.requiredJsonFields || null,
    allowedWriteRoots,
    allowedWriteRootsResolved,
    postCommands: args.postCommands || [],
    allowedPostCommands: args.allowedPostCommands || ["npm", "node", "pnpm", "yarn", "bun"],
    cleanOnFailure: args.cleanOnFailure === true,
    maxRuntimeMs: args.maxRuntimeMs || defaultMaxRuntimeMs,
    maxSnapshotFiles: args.maxSnapshotFiles || 30000,
    idempotencyKey: args.idempotencyKey || null,
    idempotencyRecordPath: null,
    lockKey,
    lockPath,
    agentCommand: agentBin,
    agentEnv: cursorRuntime.env,
    error: null,
    errorCategory: null
  };
  meta.agentArgs = buildAgentArgs(meta);
  meta.agentArgsRedacted = [...meta.agentArgs.slice(0, -1), "[prompt file pointer redacted]"];
  writeFileSync(paths.stdout, "", "utf8");
  writeFileSync(paths.stderr, "", "utf8");
  if (args.idempotencyKey) {
    meta.idempotencyRecordPath = recordIdempotentJob(args.idempotencyKey, meta);
  }
  writeMeta(meta);
  appendProviderLog(providerLogPath, jobId, "job_created", {
    model,
    mode,
    workspace,
    allowEdits,
    allowedWriteRootsResolved,
    expectedFiles,
    restrictedMode: Boolean(args.restrictedMode),
    promptSha256: promptInfo.promptSha256
  });
  return meta;
}

function launchJob(meta) {
  if (meta.idempotencyReused || meta.status !== "queued" || meta.launcherPid || meta.runnerPid || meta.agentPid) {
    return meta;
  }
  const child = spawn(process.execPath, [runnerBin, jobPaths(meta.jobId).meta], {
    cwd: meta.workspace,
    detached: true,
    stdio: "ignore"
  });
  child.unref();
  const next = { ...meta, launcherPid: child.pid, updatedAt: nowIso() };
  writeMeta(next);
  appendProviderLog(meta.providerLogPath, meta.jobId, "runner_spawned", { launcherPid: child.pid });
  return next;
}

function statFile(path) {
  try {
    const st = statSync(path);
    return { exists: true, bytes: st.size, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString() };
  } catch {
    return { exists: false, bytes: 0, mtimeMs: null, mtime: null };
  }
}

function refreshJob(jobId) {
  const meta = readMeta(jobId);
  if (["queued", "running"].includes(meta.status) && meta.runnerPid && !processAlive(meta.runnerPid)) {
    if (!meta.finishedAt) {
      const next = {
        ...meta,
        status: "exited_unknown",
        finishedAt: nowIso(),
        error: "runner process exited without writing final metadata",
        errorCategory: "agent_failed",
        updatedAt: nowIso()
      };
      writeMeta(next);
      releaseLock(next);
      return next;
    }
  }
  return meta;
}

function expectedFileState(meta) {
  return (meta.expectedFiles || []).map((file) => {
    const abs = resolveWorkspacePath(meta.workspace, file, "expectedFiles");
    return { path: file, absolutePath: abs, exists: existsSync(abs) };
  });
}

function summarizeJob(meta) {
  const stdout = statFile(meta.stdoutPath);
  const stderr = statFile(meta.stderrPath);
  const now = Date.now();
  const started = meta.startedAtMs || (meta.startedAt ? Date.parse(meta.startedAt) : null);
  const elapsedMs = meta.finishedAtMs && started ? meta.finishedAtMs - started : started ? now - started : 0;
  const lastOutputAt = [stdout.mtimeMs, stderr.mtimeMs].filter(Boolean).sort((a, b) => b - a)[0] || null;
  return {
    jobId: meta.jobId,
    status: meta.status,
    errorCategory: meta.errorCategory,
    model: meta.model,
    mode: meta.mode,
    workspace: meta.workspace,
    createdAt: meta.createdAt,
    startedAt: meta.startedAt || null,
    finishedAt: meta.finishedAt || null,
    elapsedMs,
    durationMs: meta.durationMs || null,
    runnerPid: meta.runnerPid || null,
    agentPid: meta.agentPid || null,
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    lastOutputAt: lastOutputAt ? new Date(lastOutputAt).toISOString() : null,
    changedFileCount: meta.changedFiles?.count ?? null,
    outsideAllowedCount: meta.changedFiles?.outsideAllowedCount ?? null,
    expectedFiles: expectedFileState(meta),
    contractOk: meta.contractOk ?? null,
    writeScopeOk: meta.writeScopeOk ?? null,
    partial: meta.partial ?? false,
    providerLogPath: meta.providerLogPath
  };
}

async function waitForJob(jobId, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const meta = refreshJob(jobId);
    if (!["queued", "running"].includes(meta.status)) return meta;
    await new Promise((resolveDone) => setTimeout(resolveDone, 500));
  }
  return refreshJob(jobId);
}

function parseAgentJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        return JSON.parse(candidate);
      } catch {
        // Keep scanning.
      }
    }
  }
  return null;
}

function tailString(value, maxChars) {
  if (value.length <= maxChars) return value;
  return value.slice(value.length - maxChars);
}

function readFileTail(path, maxChars) {
  if (!existsSync(path)) return "";
  const stat = statFile(path);
  if (!stat.exists || stat.bytes <= 0) return "";
  const maxBytes = Math.min(stat.bytes, Math.max(4096, Number(maxChars || 20000) * 4));
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const offset = Math.max(0, stat.bytes - maxBytes);
    const read = readSync(fd, buffer, 0, maxBytes, offset);
    return tailString(buffer.slice(0, read).toString("utf8"), Math.max(1000, Number(maxChars || 20000)));
  } finally {
    closeSync(fd);
  }
}

function fullJobResult(jobId, maxChars = 20000) {
  const meta = refreshJob(jobId);
  let parsed = null;
  let stdoutForFallback = "";
  if (existsSync(meta.resultJsonPath)) {
    parsed = readJson(meta.resultJsonPath);
  } else {
    stdoutForFallback = existsSync(meta.stdoutPath) ? readFileSync(meta.stdoutPath, "utf8") : "";
    parsed = parseAgentJson(stdoutForFallback);
  }
  return {
    job: summarizeJob(meta),
    meta,
    parsed,
    stdoutTail: stdoutForFallback
      ? tailString(stdoutForFallback, Math.max(1000, Number(maxChars || 20000)))
      : readFileTail(meta.stdoutPath, maxChars),
    stderrTail: readFileTail(meta.stderrPath, maxChars)
  };
}

function tailJob(args) {
  const meta = refreshJob(args.jobId);
  const stream = args.stream || "stdout";
  const path = stream === "stderr" ? meta.stderrPath : meta.stdoutPath;
  const offset = Math.max(0, Number(args.offset || 0));
  const maxBytes = Math.min(Math.max(1, Number(args.maxBytes || 16000)), 200000);
  const stat = statFile(path);
  if (!stat.exists || offset >= stat.bytes) {
    return { job: summarizeJob(meta), stream, offset, nextOffset: offset, eof: true, text: "" };
  }
  const fd = openSync(path, "r");
  const length = Math.min(maxBytes, stat.bytes - offset);
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, offset);
  closeSync(fd);
  return {
    job: summarizeJob(meta),
    stream,
    offset,
    nextOffset: offset + read,
    eof: offset + read >= stat.bytes,
    text: buffer.slice(0, read).toString("utf8")
  };
}

function listJobs(args = {}) {
  const limit = Math.min(Math.max(Number(args.limit || 50), 1), 500);
  const workspace = args.workspace ? resolve(args.workspace) : null;
  const jobs = [];
  for (const file of readdirSync(jobsDir)) {
    if (!/^job-\d+-[a-z0-9]+\.json$/.test(file)) continue;
    try {
      const meta = refreshJob(file.replace(/\.json$/, ""));
      if (!meta.jobId) continue;
      if (args.status && meta.status !== args.status) continue;
      if (workspace && meta.workspace !== workspace) continue;
      jobs.push(summarizeJob(meta));
    } catch {
      // Ignore broken/stale metadata.
    }
  }
  jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { jobs: jobs.slice(0, limit), count: jobs.length };
}

function killProcessTree(pid, signal = "SIGTERM") {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall through to direct kill.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

function cancelJob(jobId) {
  const meta = refreshJob(jobId);
  if (!["queued", "running"].includes(meta.status)) {
    return { job: summarizeJob(meta), cancelled: false };
  }
  killProcessTree(meta.agentPid, "SIGTERM");
  killProcessTree(meta.runnerPid || meta.launcherPid, "SIGTERM");
  const next = {
    ...meta,
    status: "cancelled",
    finishedAt: nowIso(),
    finishedAtMs: Date.now(),
    errorCategory: "cancelled",
    updatedAt: nowIso()
  };
  writeMeta(next);
  releaseLock(next);
  appendProviderLog(next.providerLogPath, next.jobId, "cancel_requested", {
    runnerPid: next.runnerPid,
    agentPid: next.agentPid
  });
  return { job: summarizeJob(next), cancelled: true };
}

async function dnsAndHttpsCheck(timeoutMs) {
  const dns = { ok: false };
  const https = { ok: false };
  try {
    const result = await lookup("api2.cursor.sh");
    dns.ok = true;
    dns.address = result.address;
    dns.family = result.family;
  } catch (error) {
    dns.error = error.message;
    dns.category = "dns";
  }
  await new Promise((resolveDone) => {
    const req = httpsRequest("https://api2.cursor.sh/", { method: "HEAD", timeout: timeoutMs }, (res) => {
      https.ok = true;
      https.statusCode = res.statusCode;
      res.resume();
      resolveDone();
    });
    req.on("timeout", () => {
      https.error = "HTTPS request timed out";
      https.category = "timeout";
      req.destroy();
      resolveDone();
    });
    req.on("error", (error) => {
      https.error = error.message;
      https.category = classifyFailureText("", "", error.message);
      resolveDone();
    });
    req.end();
  });
  return { dns, https };
}

async function healthCheck(args = {}) {
  const timeoutMs = args.timeoutMs || 30000;
  const model = args.model || defaultModel;
  const network = await dnsAndHttpsCheck(timeoutMs);
  const status = spawnSync(agentBin, ["status"], { encoding: "utf8", timeout: timeoutMs });
  const models = readModels({ force: true });
  const selectedModel = models.models.find((item) => item.id === model) || null;
  let writeSmoke = null;
  if (args.runWriteSmoke !== false) {
    const smokeRoot = resolve("/private/tmp", `cursor-agent-mcp-health-${Date.now()}`);
    mkdirSync(smokeRoot, { recursive: true });
    const job = launchJob(createJob({
      prompt: "Create health-smoke.json with JSON {\"ok\": true, \"provider\": \"cursor-agent\"}. Do not create other files.",
      workspace: smokeRoot,
      model,
      mode: "agent",
      allowEdits: true,
      allowedWriteRoots: [smokeRoot],
      expectedFiles: ["health-smoke.json"],
      requiredJsonFields: { "health-smoke.json": ["ok", "provider"] },
      maxRuntimeMs: 90000,
      restrictedMode: args.restrictedMode !== false,
      lockKey: `health:${smokeRoot}`
    }, "health_check"));
    const finished = await waitForJob(job.jobId, 95000);
    writeSmoke = fullJobResult(finished.jobId, 8000);
  }
  const ok = Boolean(
    network.dns.ok &&
      network.https.ok &&
      status.status === 0 &&
      /logged in/i.test(status.stdout || "") &&
      models.ok &&
      selectedModel &&
      (!writeSmoke || writeSmoke.job.status === "succeeded")
  );
  return {
    ok,
    network,
    auth: {
      ok: status.status === 0 && /logged in/i.test(status.stdout || ""),
      status: status.status,
      stdout: status.stdout || "",
      stderr: status.stderr || ""
    },
    models: {
      ok: models.ok,
      count: models.models.length,
      selectedModel,
      selectedModelAvailable: Boolean(selectedModel),
      error: models.error || models.stderr || null
    },
    writeSmoke
  };
}

async function runHandoff(args) {
  const mode = args.mode || (args.allowEdits ? "agent" : "ask");
  const meta = launchJob(createJob(args, "handoff"));
  const waitMs = mode === "agent"
    ? 0
    : Math.min(Number(args.syncWaitMs ?? defaultSyncWaitMs), maxSyncWaitMs);
  if (waitMs <= 0) {
    return {
      background: true,
      reason: mode === "agent" ? "agent/edit jobs return immediately by default" : "syncWaitMs is 0",
      job: summarizeJob(meta)
    };
  }
  const finished = await waitForJob(meta.jobId, waitMs);
  if (["queued", "running"].includes(finished.status)) {
    return {
      background: true,
      reason: `job still running after ${waitMs}ms`,
      job: summarizeJob(finished)
    };
  }
  return fullJobResult(finished.jobId, args.maxChars || 20000);
}

async function callTool(name, args = {}) {
  if (name === "health_check") return jsonContent(await healthCheck(args));
  if (name === "list_models") {
    const models = readModels({ force: true });
    return jsonContent(models);
  }
  if (name === "model_capabilities") {
    const models = readModels({ force: true });
    const selected = args.model ? models.models.filter((model) => model.id === args.model) : models.models;
    return jsonContent({ ok: models.ok, models: selected, found: args.model ? selected.length === 1 : true });
  }
  if (name === "list_skills") {
    return jsonContent(await runHandoff({
      ...args,
      prompt: "/skills",
      mode: "ask",
      model: args.model || "claude-4.6-sonnet-medium",
      syncWaitMs: args.syncWaitMs || 30000
    }));
  }
  if (name === "handoff") return jsonContent(await runHandoff(args));
  if (name === "start_task") return jsonContent({ job: summarizeJob(launchJob(createJob(args, "start_task"))) });
  if (name === "list_jobs") return jsonContent(listJobs(args));
  if (name === "job_status") return jsonContent({ job: summarizeJob(refreshJob(args.jobId)) });
  if (name === "tail_job") return jsonContent(tailJob(args));
  if (name === "job_result") return jsonContent(fullJobResult(args.jobId, args.maxChars || 20000));
  if (name === "cancel_job") return jsonContent(cancelJob(args.jobId));
  throw new Error(`Unknown tool: ${name}`);
}

async function handle(message) {
  if (message.method === "initialize") {
    return respond(message.id, {
      protocolVersion: message.params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "cursor-agent-mcp", version: "0.2.1" }
    });
  }
  if (message.method === "notifications/initialized") return;
  if (message.method === "tools/list") return respond(message.id, { tools });
  if (message.method === "tools/call") {
    try {
      const result = await callTool(message.params?.name, message.params?.arguments || {});
      return respond(message.id, result);
    } catch (error) {
      const payload = {
        ok: false,
        code: error.code || "tool_error",
        message: error.message || String(error),
        data: error.data || null
      };
      if (process.env.CURSOR_AGENT_MCP_DEBUG_ERRORS === "1") payload.stack = error.stack || null;
      return respond(message.id, {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }]
      });
    }
  }
  if (message.id !== undefined) return fail(message.id, -32601, `Method not found: ${message.method}`);
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    let body;
    const headerEnd = buffer.indexOf("\r\n\r\n");
    const firstNewline = buffer.indexOf("\n");
    const headerCandidate = firstNewline === -1
      ? buffer.toString("utf8")
      : buffer.slice(0, firstNewline).toString("utf8");

    if (/^Content-Length:/i.test(headerCandidate)) {
      if (headerEnd === -1) return;
      const header = buffer.slice(0, headerEnd).toString("utf8");
      const match = /^Content-Length:\s*(\d+)/im.exec(header);
      if (!match) {
        process.stderr.write("Missing Content-Length header\n");
        process.exit(1);
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + length;
      if (buffer.length < bodyEnd) return;
      body = buffer.slice(bodyStart, bodyEnd).toString("utf8");
      buffer = buffer.slice(bodyEnd);
      responseFraming = "content-length";
    } else {
      if (firstNewline === -1) return;
      body = buffer.slice(0, firstNewline).toString("utf8").trim();
      buffer = buffer.slice(firstNewline + 1);
      responseFraming = "line";
      if (!body) continue;
    }

    let message;
    try {
      message = JSON.parse(body);
    } catch (error) {
      process.stderr.write(`Invalid JSON-RPC message: ${error.message}\n`);
      continue;
    }
    handle(message).catch((error) => {
      if (message.id !== undefined) {
        fail(
          message.id,
          -32603,
          error.message || String(error),
          process.env.CURSOR_AGENT_MCP_DEBUG_ERRORS === "1" ? String(error.stack || error) : null
        );
      }
    });
  }
});
