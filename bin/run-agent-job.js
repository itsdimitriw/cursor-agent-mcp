#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const metaPath = process.argv[2];
if (!metaPath) {
  process.stderr.write("Usage: run-agent-job.js <job-meta.json>\n");
  process.exit(2);
}

const startedAtMs = Date.now();
const snapshotExcludes = new Set([
  ".git",
  "node_modules",
  ".cursor-agent-mcp",
  ".cursor",
  ".next",
  ".turbo",
  ".cache"
]);

let agentProcess = null;
let watchdog = null;
let timedOut = false;
let beforeSnapshot = null;
let finalMeta = null;

function readMeta() {
  return JSON.parse(readFileSync(metaPath, "utf8"));
}

function writeMeta(meta) {
  const tmp = `${metaPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  renameSync(tmp, metaPath);
}

function updateMeta(patch) {
  const meta = { ...readMeta(), ...patch, updatedAt: new Date().toISOString() };
  writeMeta(meta);
  finalMeta = meta;
  return meta;
}

function appendProviderLog(event, data = {}) {
  const meta = finalMeta || readMeta();
  if (!meta.providerLogPath) return;
  const entry = {
    ts: new Date().toISOString(),
    jobId: meta.jobId,
    event,
    ...data
  };
  try {
    mkdirSync(dirname(meta.providerLogPath), { recursive: true });
    writeFileSync(meta.providerLogPath, `${JSON.stringify(entry)}\n`, {
      flag: "a",
      encoding: "utf8"
    });
  } catch (error) {
    process.stderr.write(`provider log write failed: ${error.message}\n`);
  }
}

function classifyFailure(meta, stdout = "", stderr = "") {
  const text = `${meta.error || ""}\n${stdout}\n${stderr}`.toLowerCase();
  if (timedOut || meta.status === "timeout" || text.includes("timed out")) return "timeout";
  if (text.includes("enotfound") || text.includes("could not resolve host") || text.includes("dns")) return "dns";
  if (text.includes("not logged in") || text.includes("unauthorized") || text.includes("authentication")) return "auth";
  if (text.includes("rate limit") || text.includes("quota") || text.includes("usage limit")) return "quota";
  if (text.includes("unknown model") || text.includes("model") && text.includes("not available")) {
    return "model_unavailable";
  }
  if (text.includes("post command failed")) return "post_check_failed";
  if (text.includes("write scope violation")) return "write_scope_violation";
  if (text.includes("expected file missing") || text.includes("required json field missing")) {
    return "contract_failed";
  }
  return "agent_failed";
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
        // Continue scanning for a final JSON object.
      }
    }
  }
  return null;
}

function readIfExists(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function normalizeRel(path) {
  return path.split(sep).join("/");
}

function walkSnapshot(root, workspace, options = {}) {
  const maxFiles = options.maxFiles || 30000;
  const files = {};
  let truncated = false;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!snapshotExcludes.has(entry.name)) stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (Object.keys(files).length >= maxFiles) {
        truncated = true;
        continue;
      }
      try {
        const st = statSync(full);
        const rel = normalizeRel(relative(workspace, full));
        files[rel] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
      } catch {
        // Ignore files that vanish while walking.
      }
    }
  }
  return { files, truncated };
}

function diffSnapshots(before, after) {
  const added = [];
  const modified = [];
  const deleted = [];
  const beforeFiles = before?.files || {};
  const afterFiles = after?.files || {};
  for (const [rel, info] of Object.entries(afterFiles)) {
    const old = beforeFiles[rel];
    if (!old) added.push(rel);
    else if (old.size !== info.size || old.mtimeMs !== info.mtimeMs) modified.push(rel);
  }
  for (const rel of Object.keys(beforeFiles)) {
    if (!afterFiles[rel]) deleted.push(rel);
  }
  return { added, modified, deleted };
}

function resolveWorkspacePath(workspace, value) {
  return isAbsolute(value) ? resolve(value) : resolve(workspace, value);
}

function validateExpectedFiles(meta) {
  const expected = [];
  for (const file of meta.expectedFiles || []) {
    const abs = resolveWorkspacePath(meta.workspace, file);
    expected.push({
      path: file,
      absolutePath: abs,
      exists: existsSync(abs)
    });
  }
  return expected;
}

function getField(value, dotted) {
  let current = value;
  for (const part of dotted.split(".")) {
    if (current && Object.prototype.hasOwnProperty.call(current, part)) current = current[part];
    else return { exists: false };
  }
  return { exists: true, value: current };
}

function normalizeRequiredJsonFields(requiredJsonFields) {
  if (!requiredJsonFields) return [];
  let value = requiredJsonFields;
  if (typeof value === "string") {
    value = JSON.parse(value);
  }
  if (Array.isArray(value)) return value;
  if (typeof value !== "object" || value === null) {
    throw new Error("requiredJsonFields must be an object, array, or JSON string");
  }
  return Object.entries(value).map(([file, fields]) => ({ file, fields }));
}

function validateRequiredJsonFields(meta) {
  const checks = [];
  for (const entry of normalizeRequiredJsonFields(meta.requiredJsonFields)) {
    const file = entry.file || entry.path;
    const fields = entry.fields || [];
    const abs = resolveWorkspacePath(meta.workspace, file);
    const check = { file, absolutePath: abs, ok: true, fields: [] };
    try {
      const parsed = JSON.parse(readFileSync(abs, "utf8"));
      for (const field of fields) {
        const result = getField(parsed, field);
        check.fields.push({ field, exists: result.exists });
        if (!result.exists) check.ok = false;
      }
    } catch (error) {
      check.ok = false;
      check.error = error.message;
    }
    checks.push(check);
  }
  return checks;
}

function changedFileSummary(meta) {
  const after = walkSnapshot(meta.workspace, meta.workspace, { maxFiles: meta.maxSnapshotFiles });
  const diff = diffSnapshots(beforeSnapshot, after);
  const allowedRoots = (meta.allowedWriteRootsResolved || [meta.workspace]).map((root) => resolve(root));
  const all = [...diff.added, ...diff.modified, ...diff.deleted];
  const outsideAllowed = all.filter((rel) => {
    const abs = resolve(meta.workspace, rel);
    return !allowedRoots.some((root) => isInside(abs, root));
  });
  return {
    ...diff,
    outsideAllowed,
    count: all.length,
    outsideAllowedCount: outsideAllowed.length,
    snapshotTruncated: Boolean(beforeSnapshot?.truncated || after.truncated)
  };
}

function runPostCommands(meta) {
  const results = [];
  const allowedRoots = (meta.allowedWriteRootsResolved || [meta.workspace]).map((root) => resolve(root));
  const allowedCommands = new Set(meta.allowedPostCommands || ["npm", "node", "pnpm", "yarn", "bun"]);
  for (const commandSpec of meta.postCommands || []) {
    const command = commandSpec.command;
    const args = Array.isArray(commandSpec.args) ? commandSpec.args : [];
    const cwd = resolveWorkspacePath(meta.workspace, commandSpec.cwd || ".");
    const timeoutMs = commandSpec.timeoutMs || 120000;
    const commandBase = String(command || "").split("/").pop();
    if (!command || command.includes(" ") || !allowedCommands.has(commandBase)) {
      results.push({ ...commandSpec, ok: false, error: "post command is not allowed" });
      break;
    }
    if (!allowedRoots.some((root) => isInside(cwd, root))) {
      results.push({ ...commandSpec, ok: false, error: "post command cwd is outside allowed write roots" });
      break;
    }
    const startedAt = new Date().toISOString();
    const result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024
    });
    results.push({
      command,
      args,
      cwd,
      timeoutMs,
      startedAt,
      finishedAt: new Date().toISOString(),
      status: result.status,
      signal: result.signal,
      ok: result.status === 0 && !result.error,
      error: result.error ? result.error.message : null,
      stdoutTail: (result.stdout || "").slice(-8000),
      stderrTail: (result.stderr || "").slice(-8000)
    });
    if (result.status !== 0 || result.error) break;
  }
  return results;
}

function cleanupAddedFiles(meta, changedFiles) {
  if (!meta.cleanOnFailure) return { attempted: false };
  const removed = [];
  const failed = [];
  const allowedRoots = (meta.allowedWriteRootsResolved || [meta.workspace]).map((root) => resolve(root));
  for (const rel of changedFiles.added || []) {
    const abs = resolve(meta.workspace, rel);
    if (!allowedRoots.some((root) => isInside(abs, root))) continue;
    try {
      rmSync(abs, { force: true, recursive: true });
      removed.push(rel);
    } catch (error) {
      failed.push({ path: rel, error: error.message });
    }
  }
  return { attempted: true, removed, failed };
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
    // Process may already be gone.
  }
}

function releaseLock(meta) {
  if (!meta.lockPath) return;
  try {
    unlinkSync(meta.lockPath);
  } catch {
    // Lock may already have been removed by recovery code.
  }
}

async function main() {
  let meta = updateMeta({
    status: "running",
    runnerPid: process.pid,
    startedAt: new Date().toISOString(),
    startedAtMs
  });
  appendProviderLog("job_started", {
    model: meta.model,
    mode: meta.mode,
    workspace: meta.workspace,
    restrictedMode: Boolean(meta.restrictedMode)
  });

  beforeSnapshot = walkSnapshot(meta.workspace, meta.workspace, { maxFiles: meta.maxSnapshotFiles });
  meta = updateMeta({ snapshotBefore: { fileCount: Object.keys(beforeSnapshot.files).length, truncated: beforeSnapshot.truncated } });

  if (meta.maxRuntimeMs && meta.maxRuntimeMs > 0) {
    watchdog = setTimeout(() => {
      timedOut = true;
      appendProviderLog("job_timeout", { maxRuntimeMs: meta.maxRuntimeMs });
      killProcessTree(agentProcess?.pid, "SIGTERM");
      setTimeout(() => killProcessTree(agentProcess?.pid, "SIGKILL"), 5000).unref();
    }, meta.maxRuntimeMs);
    watchdog.unref();
  }

  const stdoutFd = "a";
  const stderrFd = "a";
  const env = { ...process.env, ...(meta.agentEnv || {}) };
  agentProcess = spawn(meta.agentCommand, meta.agentArgs, {
    cwd: meta.workspace,
    detached: true,
    env,
    stdio: [
      "ignore",
      openSync(meta.stdoutPath, stdoutFd),
      openSync(meta.stderrPath, stderrFd)
    ]
  });

  updateMeta({ agentPid: agentProcess.pid });
  appendProviderLog("agent_spawned", {
    agentPid: agentProcess.pid,
    command: meta.agentCommand,
    args: meta.agentArgsRedacted
  });

  const { code, signal } = await new Promise((resolveDone) => {
    agentProcess.on("close", (exitCode, exitSignal) => resolveDone({ code: exitCode, signal: exitSignal }));
    agentProcess.on("error", (error) => resolveDone({ code: null, signal: null, error }));
  });

  if (watchdog) clearTimeout(watchdog);
  meta = readMeta();
  const stdout = readIfExists(meta.stdoutPath);
  const stderr = readIfExists(meta.stderrPath);
  const parsed = parseAgentJson(stdout);
  if (parsed) writeFileSync(meta.resultJsonPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

  const postCommandResults = runPostCommands(meta);
  const postCommandsOk = postCommandResults.every((result) => result.ok);
  const changedFiles = changedFileSummary(meta);
  const expectedFileChecks = validateExpectedFiles(meta);
  const requiredJsonFieldChecks = validateRequiredJsonFields(meta);
  const expectedOk = expectedFileChecks.every((check) => check.exists);
  const jsonOk = requiredJsonFieldChecks.every((check) => check.ok);
  const writeScopeOk = changedFiles.outsideAllowedCount === 0;
  const agentOk = !timedOut && code === 0 && !signal && parsed?.is_error !== true;
  const ok = agentOk && postCommandsOk && expectedOk && jsonOk && writeScopeOk;

  let status = ok ? "succeeded" : "failed";
  if (timedOut) status = "timeout";
  const partial = !ok && changedFiles.count > 0;
  const cleanup = partial ? cleanupAddedFiles(meta, changedFiles) : { attempted: false };
  const finishedAtMs = Date.now();
  const failureMessages = [];
  for (const check of expectedFileChecks) {
    if (!check.exists) failureMessages.push(`expected file missing: ${check.path}`);
  }
  for (const check of requiredJsonFieldChecks) {
    if (!check.ok) failureMessages.push(`required json field missing: ${check.file}`);
  }
  if (!writeScopeOk) failureMessages.push(`write scope violation: ${changedFiles.outsideAllowed.join(", ")}`);
  if (!postCommandsOk) failureMessages.push("post command failed");

  const final = updateMeta({
    status,
    finishedAt: new Date().toISOString(),
    finishedAtMs,
    durationMs: finishedAtMs - startedAtMs,
    exitCode: code,
    signal,
    parsedStatus: parsed?.subtype || null,
    isError: parsed?.is_error ?? null,
    error: failureMessages.length ? failureMessages.join("; ") : null,
    errorCategory: ok ? null : classifyFailure({ ...meta, status, error: failureMessages.join("; ") }, stdout, stderr),
    partial,
    cleanup,
    changedFiles,
    postCommandResults,
    expectedFileChecks,
    requiredJsonFieldChecks,
    contractOk: expectedOk && jsonOk,
    writeScopeOk
  });
  appendProviderLog("job_finished", {
    status: final.status,
    durationMs: final.durationMs,
    exitCode: code,
    signal,
    errorCategory: final.errorCategory,
    changedFileCount: changedFiles.count,
    outsideAllowedCount: changedFiles.outsideAllowedCount
  });
  releaseLock(final);
  process.exit(ok ? 0 : 1);
}

process.on("SIGTERM", () => {
  timedOut = false;
  const meta = updateMeta({
    status: "cancelled",
    finishedAt: new Date().toISOString(),
    finishedAtMs: Date.now(),
    durationMs: Date.now() - startedAtMs,
    signal: "SIGTERM",
    errorCategory: "cancelled"
  });
  appendProviderLog("job_cancelled", { signal: "SIGTERM" });
  killProcessTree(agentProcess?.pid, "SIGTERM");
  releaseLock(meta);
  process.exit(143);
});

main().catch((error) => {
  const meta = updateMeta({
    status: timedOut ? "timeout" : "failed",
    finishedAt: new Date().toISOString(),
    finishedAtMs: Date.now(),
    durationMs: Date.now() - startedAtMs,
    error: error.stack || error.message,
    errorCategory: classifyFailure({ error: error.message || String(error) })
  });
  appendProviderLog("job_failed", { error: error.message || String(error), errorCategory: meta.errorCategory });
  releaseLock(meta);
  process.exit(1);
});
