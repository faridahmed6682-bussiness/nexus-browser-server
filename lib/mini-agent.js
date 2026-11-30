'use strict';
/**
 * lib/mini-agent.js — minimal bash-tool coding loop, a port of the DESIGN
 * of SWE-agent/mini-swe-agent (SWE-agent/mini-swe-agent, ~10k stars, MIT)
 * into the Nexus browser worker. NO Python is imported and none of
 * mini-swe-agent's code is copied: the ~100-line agent is re-implemented
 * in Node against the worker's own shared LLM client (lib/agent-llm.js).
 *
 * WHAT WAS ADOPTED (mini-swe-agent v2, src/minisweagent/agents/default.py
 * + src/minisweagent/environments/local.py, read 2026-12-01):
 *  - ONE tool only: bash. The model gets no tool-calling interface and
 *    no fixed action vocabulary — it emits a single bash command per
 *    step (```bash fence, or {"action":"bash","command":"..."} JSON).
 *  - LINEAR history: every step appends to one message list and the
 *    whole list is passed to the model on the next step. The trajectory
 *    IS the prompt, so debugging is reading the messages.
 *  - STATELESS execution: every action runs as its own fresh `bash -c`
 *    (child_process.spawn, process-group kill on timeout) — no stateful
 *    shell session, so an action can never wedge the next one.
 *  - COMPLETION SIGNAL: an action whose stdout starts with the line
 *    COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT (returncode 0) ends the run;
 *    the rest of the output is the submission.
 *  - STOP CONDITIONS: step limit, wall-time limit, and a cap on
 *    consecutive unparsable replies (mini: 3) -> RepeatedFormatError.
 *    An unparsable reply is fed back as an observation and the loop
 *    continues; only repeats abort it.
 *  - TRAJECTORY SAVE: serialize() after every step (mini saves to
 *    output_path; here the trajectory rides in the job result).
 *
 * WHAT IS NEXUS'S OWN CHOICE (mini publishes none of these):
 *  - The model is the worker's DEDICATED agent LLM chain
 *    (BROWSER_AGENT_GEMINI_KEY -> gemini-3.6-flash -> gemini-3.1-flash-lite
 *    -> OpenRouter qwen/qwen3-coder:free, via lib/agent-llm.js). NEVER
 *    Groq, NEVER any chat agent's key. Keys come from env vars ONLY,
 *    read fresh on every call, and are never logged or returned.
 *  - Defaults: 20 steps, 10-minute wall time (job maxMinutes, cap 20),
 *    30s per command, 20,000 chars of output kept per step.
 *  - COST LIMIT: mini tracks dollars per call; the worker's legs are
 *    free APIs with no billing, so cost is always 0 and costLimit is
 *    accepted for shape-compatibility but never trips.
 *
 * SAFETY — READ BEFORE WIRING THIS TO ANYTHING ELSE:
 *  - Bash runs UNSANDBOXED on the worker host (Render/Railway free
 *    plans have no sandbox). The controls are confinement, not a
 *    sandbox: (1) every run gets a FRESH per-job workdir under the OS
 *    temp dir and cwd is pinned to it; (2) the child env is SCRUBBED —
 *    only PATH/HOME/TMPDIR/LANG survive, so process.env secrets
 *    (BROWSER_WORKER_KEY, BROWSER_AGENT_*_KEY, Firebase creds) are
 *    NOT visible to commands; (3) a narrow denylist blocks the most
 *    destructive host commands (rm -rf /, mkfs, shutdown, fork bombs,
 *    writes to /dev/*, `curl|sh` remote-code pipes); (4) every command
 *    and its (truncated) output is logged into the job steps, so the
 *    run is auditable. The denylist is defense-in-depth, not a
 *    guarantee — a model determined to be destructive inside its own
 *    workdir still can be. Treat this endpoint as privileged: it is
 *    behind the same x-api-key auth as every other /api/* route, and
 *    it must never be exposed without that auth.
 *  - No new npm dependencies: Node 20 built-ins + global fetch (via
 *    lib/agent-llm.js).
 *
 * Wiring contract (server.js):
 *   runMiniAgent(job, update, opts?) -> {
 *     ok, status, submission, exitStatus, stepsTaken, nModelCalls, error }
 *   status: 'done' | 'failed' | 'cancelled' | 'timeout'
 *           | 'not-configured' | 'limits-exceeded'
 *   opts.modelQuery is test-only injection (stub model for dry runs).
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildLegs,
  pickLeg,
  callLeg,
  parseActionReply,
  anyLegConfigured,
} = require('./agent-llm');

const COMPLETE_MARKER = 'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT';
const DEFAULT_STEP_LIMIT = 20;
const DEFAULT_WALL_TIME_LIMIT_SECONDS = 600; // 10 minutes
const DEFAULT_MAX_CONSECUTIVE_FORMAT_ERRORS = 3; // mini's default
const DEFAULT_COMMAND_TIMEOUT_MS = 30000; // mini's LocalEnvironment default
const MAX_OUTPUT_CHARS = 20000; // output kept per step (rest truncated)
const MAX_TASK_CHARS = 8000; // same cap as POST /api/agent/build prompts
const MAX_COMMAND_CHARS = 8000;
const MINI_VERSION = 'mini-swe-agent-port-1.0';

// Narrow denylist: the most destructive host commands. Defense-in-depth
// only — the real controls are the per-job workdir + scrubbed env above.
// Each entry is { re, why }; a match fails the step WITHOUT executing.
const BLOCKED_COMMANDS = [
  { re: /(^|[;&|]\s*)rm\s+[^|;]*-rf?\s+\//, why: 'rm -rf against a root path' },
  { re: /\bmkfs(\.|$|\s)/, why: 'mkfs (filesystem format)' },
  { re: /\b(shutdown|reboot|halt|poweroff)\b/, why: 'host shutdown/reboot' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, why: 'fork bomb' },
  { re: />\s*\/dev\/(sda|nvme|vda|xvda|disk)/, why: 'raw write to a block device' },
  { re: /\bdd\b[^|;]*\bof=\/dev\//, why: 'dd to a device' },
  { re: /\b(curl|wget)\b[^|;]*\|\s*(sh|bash)\b/, why: 'piping a remote download straight into a shell' },
  { re: /\b(chmod|chown)\b[^|;]*\s+(\/|\/etc|\/usr)/, why: 'permission change outside the workdir' },
  { re: /\beval\s+\$\(/, why: 'eval of command substitution' },
];

const ERR_NOT_CONFIGURED =
  'মিনি এজেন্টের API কী সেট করা হয়নি — সার্ভারে BROWSER_AGENT_GEMINI_KEY দিন · Mini agent API key is not configured — set BROWSER_AGENT_GEMINI_KEY on the server';
const ERR_NO_TASK =
  'কাজের নির্দেশনা দেওয়া হয়নি · No task was provided';
const ERR_CANCELLED =
  'কাজ বন্ধ করে দেওয়া হয়েছে · Work was cancelled';
const ERR_TIMEOUT =
  'সময় শেষ — নির্ধারিত সময়ের মধ্যে কাজ শেষ হয়নি · Timed out — the task did not finish in time';

const MINI_SYSTEM_PROMPT =
  'You are a coding agent with exactly ONE tool: bash. On each step reply with exactly one bash command, either as a ```bash fenced code block or as JSON {"action":"bash","command":"..."}. ' +
  'Do not explain, do not output anything else. The command runs in a fresh empty working directory; files you write there persist across steps. ' +
  'Use the shell to inspect, write, edit, and test files (cat, ls, grep, printf, node, python3, etc.). ' +
  'When the task is complete, run a final command whose printed output starts with the line ' + COMPLETE_MARKER + ' followed by your final submission text (the finished result or a short summary).';

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests — no I/O, no keys)
// ---------------------------------------------------------------------------

/**
 * Parse one model reply into { command } or null (mini's FormatError).
 * Accepts {"action":"bash","command":"..."} JSON first (via the shared
 * parseActionReply), then a single ```bash fenced block.
 */
function parseMiniReply(text) {
  const s = typeof text === 'string' ? text : '';
  const parsed = parseActionReply(s);
  if (parsed && parsed.action === 'bash' && typeof parsed.command === 'string' && parsed.command.trim()) {
    return { command: parsed.command };
  }
  const fence = s.match(/```bash\s*\n([\s\S]*?)```/);
  if (fence && fence[1] && fence[1].trim()) {
    return { command: fence[1].replace(/\n$/, '') };
  }
  return null;
}

/**
 * mini's completion signal: stdout's FIRST line is the marker and the
 * command exited 0. Returns the submission (rest of stdout) or null.
 */
function completionFromOutput(output, returncode) {
  if (returncode !== 0) return null;
  const lines = String(output || '').split('\n');
  if (lines.length === 0 || lines[0].trim() !== COMPLETE_MARKER) return null;
  return lines.slice(1).join('\n').trim();
}

/** Denylist check: { blocked: true, why } or { blocked: false }. */
function blockedCommand(command) {
  const s = typeof command === 'string' ? command : '';
  for (const entry of BLOCKED_COMMANDS) {
    if (entry.re.test(s)) return { blocked: true, why: entry.why };
  }
  return { blocked: false };
}

function truncate(str, n) {
  const s = typeof str === 'string' ? str : '';
  return s.length > n ? s.slice(0, n) + '\n…[truncated]' : s;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Stateless bash execution (mini's LocalEnvironment, Node edition)
// ---------------------------------------------------------------------------

/**
 * Run ONE command as its own fresh `bash -c` in `cwd`, with a scrubbed
 * env (PATH/HOME/TMPDIR/LANG only — no host secrets leak in) and a
 * process-group kill on timeout (mini kills the whole group so no
 * children are orphaned). Returns { output, returncode, exceptionInfo }.
 */
function executeBash(command, { cwd, timeoutMs } = {}) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_COMMAND_TIMEOUT_MS;
  const workdir = cwd || os.tmpdir();
  // Scrubbed env: the child sees NO host secrets (no BROWSER_* keys,
  // no Firebase creds). PATH is inherited so system tools resolve.
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workdir,
    TMPDIR: workdir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn('bash', ['-c', command], {
        cwd: workdir,
        env,
        detached: true,
        windowsHide: true,
      });
    } catch (err) {
      finish({ output: '', returncode: -1, exceptionInfo: 'Failed to start bash: ' + (err && err.message ? err.message : String(err)) });
      return;
    }
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* already gone */ }
      try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
      finish({
        output: truncate(stdout + (stderr ? '\n[stderr]\n' + stderr : ''), MAX_OUTPUT_CHARS),
        returncode: -1,
        exceptionInfo: 'Command timed out after ' + timeout + 'ms (process group killed)',
      });
    }, timeout);
    if (timer.unref) timer.unref();
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ output: truncate(stdout, MAX_OUTPUT_CHARS), returncode: -1, exceptionInfo: 'Failed to run command: ' + (err && err.message ? err.message : String(err)) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({
        output: truncate(stdout + (stderr ? '\n[stderr]\n' + stderr : ''), MAX_OUTPUT_CHARS),
        returncode: typeof code === 'number' ? code : -1,
        exceptionInfo: '',
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Default model query — the worker's dedicated LLM chain, linear history
// ---------------------------------------------------------------------------

/** Render the linear message list into one user-content string. */
function renderHistory(messages) {
  return messages.map((m) => {
    const role = m.role === 'assistant' ? 'ASSISTANT' : m.role === 'observation' ? 'OBSERVATION' : 'USER';
    return '[' + role + ']\n' + (m.content || '');
  }).join('\n\n');
}

/**
 * One model call over the shared failover chain. Returns { text } or
 * { error: 'unavailable' } when every leg is cooling / unconfigured —
 * the caller turns that into a clean exit, never a spin.
 */
async function defaultModelQuery(messages) {
  const legs = buildLegs();
  const tried = new Set();
  for (;;) {
    const leg = pickLeg(legs, tried);
    if (!leg) return { error: 'unavailable' };
    tried.add(leg.id);
    const result = await callLeg(leg, MINI_SYSTEM_PROMPT, renderHistory(messages));
    if (result.error) continue; // cooled (or transient) — try the next leg
    return { text: typeof result.text === 'string' ? result.text : '' };
  }
}

// ---------------------------------------------------------------------------
// The agent — mini-swe-agent's DefaultAgent control flow, in Node
// ---------------------------------------------------------------------------

class FormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FormatError';
  }
}

class MiniAgent {
  /**
   * @param {object} opts
   * @param {function} [opts.modelQuery] — (messages) => { text } | { error }.
   *   Defaults to the dedicated LLM chain. Tests inject a stub here.
   * @param {function} [opts.isCancelled] — () => boolean. Checked between steps.
   * @param {string} [opts.cwd] — workdir commands run in.
   * @param {number} [opts.stepLimit] — default 20.
   * @param {number} [opts.wallTimeLimitSeconds] — default 600, 0 = no limit.
   * @param {number} [opts.maxConsecutiveFormatErrors] — default 3, 0 = no limit.
   * @param {number} [opts.commandTimeoutMs] — default 30000.
   * @param {function} [opts.onStep] — (info) called after each step.
   */
  constructor(opts = {}) {
    this.modelQuery = typeof opts.modelQuery === 'function' ? opts.modelQuery : defaultModelQuery;
    this.isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => false;
    this.cwd = typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : os.tmpdir();
    this.stepLimit = Number.isFinite(opts.stepLimit) && opts.stepLimit > 0 ? Math.floor(opts.stepLimit) : DEFAULT_STEP_LIMIT;
    this.wallTimeLimitSeconds = Number.isFinite(opts.wallTimeLimitSeconds) && opts.wallTimeLimitSeconds >= 0
      ? Math.floor(opts.wallTimeLimitSeconds)
      : DEFAULT_WALL_TIME_LIMIT_SECONDS;
    this.maxConsecutiveFormatErrors = Number.isFinite(opts.maxConsecutiveFormatErrors) && opts.maxConsecutiveFormatErrors >= 0
      ? Math.floor(opts.maxConsecutiveFormatErrors)
      : DEFAULT_MAX_CONSECUTIVE_FORMAT_ERRORS;
    this.commandTimeoutMs = Number.isFinite(opts.commandTimeoutMs) && opts.commandTimeoutMs > 0
      ? Math.floor(opts.commandTimeoutMs)
      : DEFAULT_COMMAND_TIMEOUT_MS;
    this.onStep = typeof opts.onStep === 'function' ? opts.onStep : null;
    this.messages = [];
    this.nCalls = 0;
    this.cost = 0; // free legs: no billing, always 0 (see header)
    this.nConsecutiveFormatErrors = 0;
    this._startTime = Date.now();
  }

  addMessages(...messages) {
    this.messages.push(...messages);
    return messages;
  }

  /** Serialize the trajectory (mini's save/serialize, same shape). */
  serialize() {
    const last = this.messages.length > 0 ? this.messages[this.messages.length - 1] : {};
    const extra = (last && last.extra) || {};
    return {
      info: {
        model_stats: { api_calls: this.nCalls },
        config: {
          step_limit: this.stepLimit,
          wall_time_limit_seconds: this.wallTimeLimitSeconds,
          max_consecutive_format_errors: this.maxConsecutiveFormatErrors,
        },
        agent_type: 'MiniAgent',
        mini_version: MINI_VERSION,
        exit_status: extra.exit_status || '',
        submission: extra.submission || '',
      },
      messages: this.messages,
      trajectory_format: 'mini-swe-agent-port-1.0',
    };
  }

  /** Run step() until an exit message appears. Returns the exit extra. */
  async run(task) {
    this.messages = [];
    this.addMessages(
      { role: 'system', content: MINI_SYSTEM_PROMPT },
      { role: 'user', content: 'Task: ' + String(task == null ? '' : task) },
    );
    for (;;) {
      try {
        await this.step();
        this.nConsecutiveFormatErrors = 0; // reset on any clean step
      } catch (err) {
        if (err instanceof FormatError) {
          this.nConsecutiveFormatErrors += 1;
          if (this.maxConsecutiveFormatErrors > 0
            && this.nConsecutiveFormatErrors >= this.maxConsecutiveFormatErrors) {
            this.addMessages(
              { role: 'observation', content: 'Format error: ' + err.message },
              { role: 'exit', content: 'RepeatedFormatError', extra: { exit_status: 'RepeatedFormatError', submission: '' } },
            );
          } else {
            this.addMessages({ role: 'observation', content: 'Format error: ' + err.message + ' Reply with exactly one ```bash fenced block.' });
          }
        } else {
          throw err;
        }
      }
      if (this.onStep) {
        try { this.onStep(this.serialize()); } catch (_) { /* step hook must never break the run */ }
      }
      const last = this.messages.length > 0 ? this.messages[this.messages.length - 1] : null;
      if (last && last.role === 'exit') break;
    }
    const last = this.messages[this.messages.length - 1];
    return (last && last.extra) || {};
  }

  /** One step: query the model, execute its bash action. */
  async step() {
    if (this.isCancelled()) {
      this.addMessages({ role: 'exit', content: 'Cancelled', extra: { exit_status: 'Cancelled', submission: '' } });
      return;
    }
    const message = await this.query();
    await this.executeActions(message);
  }

  /** Query the model; limit breaches become exit messages (mini's query). */
  async query() {
    if (this.stepLimit > 0 && this.nCalls >= this.stepLimit) {
      this.addMessages({ role: 'exit', content: 'LimitsExceeded', extra: { exit_status: 'LimitsExceeded', submission: '' } });
      return { role: 'exit', content: 'LimitsExceeded' };
    }
    const elapsed = Math.floor((Date.now() - this._startTime) / 1000);
    if (this.wallTimeLimitSeconds > 0 && elapsed >= this.wallTimeLimitSeconds) {
      this.addMessages({ role: 'exit', content: 'TimeExceeded', extra: { exit_status: 'TimeExceeded', submission: '' } });
      return { role: 'exit', content: 'TimeExceeded' };
    }
    this.nCalls += 1;
    const result = await this.modelQuery(this.messages);
    if (result && result.error === 'unavailable') {
      this.addMessages({ role: 'exit', content: 'ModelUnavailable', extra: { exit_status: 'ModelUnavailable', submission: '' } });
      return { role: 'exit', content: 'ModelUnavailable' };
    }
    const text = result && typeof result.text === 'string' ? result.text : '';
    const message = { role: 'assistant', content: text };
    this.addMessages(message);
    return message;
  }

  /** Execute the bash action in the message; append the observation. */
  async executeActions(message) {
    if (!message || message.role === 'exit') return;
    const parsed = parseMiniReply(message.content || '');
    if (!parsed) {
      throw new FormatError('no bash command found (need one ```bash block or {"action":"bash","command":"..."} JSON)');
    }
    const command = parsed.command;
    if (command.length > MAX_COMMAND_CHARS) {
      throw new FormatError('command exceeds ' + MAX_COMMAND_CHARS + ' chars');
    }
    const blocked = blockedCommand(command);
    if (blocked.blocked) {
      this.addMessages({
        role: 'observation',
        content: '$ ' + truncate(command, 500) + '\n[blocked: ' + blocked.why + ' — command not executed]',
      });
      return;
    }
    const output = await executeBash(command, { cwd: this.cwd, timeoutMs: this.commandTimeoutMs });
    const submission = completionFromOutput(output.output, output.returncode);
    if (submission !== null) {
      this.addMessages(
        { role: 'observation', content: '$ ' + truncate(command, 500) + '\n' + output.output },
        { role: 'exit', content: submission, extra: { exit_status: 'Submitted', submission } },
      );
      return;
    }
    this.addMessages({
      role: 'observation',
      content: '$ ' + truncate(command, 500) + '\n' + output.output
        + (output.exceptionInfo ? '\n[error: ' + output.exceptionInfo + ']' : '')
        + '\n[exit code: ' + output.returncode + ']',
    });
  }
}

// ---------------------------------------------------------------------------
// Job wrapper — same shape as runAiStudioBuild / runBrowserLoop
// ---------------------------------------------------------------------------

/**
 * Run a mini-agent job. `job.params`: { task, maxMinutes?, maxSteps? }.
 * Creates a fresh per-job workdir under the OS temp dir and removes it
 * afterwards (best-effort). Returns the job result object.
 */
async function runMiniAgent(job, update, opts = {}) {
  const safeUpdate = (text, progress) => {
    try {
      if (typeof update === 'function') update(text, progress);
    } catch (_) { /* step logging must never break the run */ }
  };
  const params = (job && job.params) || {};
  const task = typeof params.task === 'string' ? params.task : '';
  const maxMinutesRaw = Number(params.maxMinutes);
  const maxMinutes = Number.isFinite(maxMinutesRaw) && maxMinutesRaw > 0
    ? Math.min(maxMinutesRaw, 20)
    : 10;
  const maxStepsRaw = Number(params.maxSteps);
  const maxSteps = Number.isFinite(maxStepsRaw) && maxStepsRaw > 0
    ? Math.min(Math.floor(maxStepsRaw), 50)
    : DEFAULT_STEP_LIMIT;

  if (!anyLegConfigured() && typeof opts.modelQuery !== 'function') {
    return {
      ok: false,
      status: 'not-configured',
      submission: '',
      exitStatus: 'NotConfigured',
      stepsTaken: 0,
      nModelCalls: 0,
      error: ERR_NOT_CONFIGURED,
    };
  }
  if (!task.trim() || task.length > MAX_TASK_CHARS) {
    return {
      ok: false,
      status: 'failed',
      submission: '',
      exitStatus: 'InvalidTask',
      stepsTaken: 0,
      nModelCalls: 0,
      error: ERR_NO_TASK,
    };
  }

  let workdir = null;
  try {
    workdir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mini-agent-'));
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      submission: '',
      exitStatus: 'WorkdirFailed',
      stepsTaken: 0,
      nModelCalls: 0,
      error: 'কাজের ফোল্ডার বানানো যায়নি · Could not create a work directory: ' + (err && err.message ? err.message : String(err)),
    };
  }

  const agent = new MiniAgent({
    modelQuery: opts.modelQuery,
    isCancelled: () => Boolean(job && job._cancelled),
    cwd: workdir,
    stepLimit: maxSteps,
    wallTimeLimitSeconds: maxMinutes * 60,
    onStep: (trajectory) => {
      const steps = trajectory && trajectory.messages
        ? trajectory.messages.filter((m) => m.role === 'observation').length
        : 0;
      safeUpdate('মিনি এজেন্ট ধাপ ' + steps + ' · Mini agent step ' + steps, Math.min(95, 10 + steps * 5));
    },
  });

  try {
    safeUpdate('মিনি এজেন্ট শুরু হচ্ছে · Starting mini agent…', 5);
    const exit = await agent.run(task);
    const exitStatus = exit.exit_status || '';
    const submission = exit.submission || '';
    const stepsTaken = agent.messages.filter((m) => m.role === 'observation').length;
    if (exitStatus === 'Submitted') {
      safeUpdate('কাজ শেষ · Task complete', 100);
      return {
        ok: true,
        status: 'done',
        submission,
        exitStatus,
        stepsTaken,
        nModelCalls: agent.nCalls,
        trajectory: agent.serialize(),
        error: null,
      };
    }
    if (exitStatus === 'Cancelled') {
      return {
        ok: false, status: 'cancelled', submission, exitStatus,
        stepsTaken, nModelCalls: agent.nCalls, error: ERR_CANCELLED,
      };
    }
    if (exitStatus === 'TimeExceeded') {
      return {
        ok: false, status: 'timeout', submission, exitStatus,
        stepsTaken, nModelCalls: agent.nCalls, error: ERR_TIMEOUT,
      };
    }
    if (exitStatus === 'ModelUnavailable') {
      return {
        ok: false,
        status: 'failed',
        submission,
        exitStatus,
        stepsTaken,
        nModelCalls: agent.nCalls,
        error: 'সব এজেন্ট মডেল এখন ঠান্ডা হচ্ছে — একটু পরে আবার চেষ্টা করুন · All agent models are cooling down — try again shortly',
      };
    }
    // LimitsExceeded / RepeatedFormatError / anything else: a clean stop,
    // never a spin — the trajectory in the result shows what happened.
    return {
      ok: false,
      status: exitStatus === 'LimitsExceeded' ? 'limits-exceeded' : 'failed',
      submission,
      exitStatus,
      stepsTaken,
      nModelCalls: agent.nCalls,
      trajectory: agent.serialize(),
      error: 'মিনি এজেন্ট থেমেছে (' + exitStatus + ') · Mini agent stopped (' + exitStatus + ')',
    };
  } finally {
    if (workdir) {
      await fs.promises.rm(workdir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

module.exports = {
  MiniAgent,
  runMiniAgent,
  parseMiniReply,
  completionFromOutput,
  blockedCommand,
  executeBash,
  MINI_SYSTEM_PROMPT,
  COMPLETE_MARKER,
  DEFAULT_STEP_LIMIT,
  DEFAULT_WALL_TIME_LIMIT_SECONDS,
  DEFAULT_MAX_CONSECUTIVE_FORMAT_ERRORS,
  DEFAULT_COMMAND_TIMEOUT_MS,
};
