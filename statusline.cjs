#!/usr/bin/env node
// Status line: project, branch, model, effort, context, rate limits. Nothing on the
// render path waits on the network or on a subprocess - the status line is
// cancelled if it is still running when the next update fires.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { contextThresholds } = require('./thresholds.cjs');

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const CYAN = '\x1b[36m';
const MAGENTA = '\x1b[35m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';

// Notifications and the verbose token counter share this row and truncate it
// from the right, so a long project name would push out the numbers.
const MAX_PROJECT = 20;

const RATE_WARN_PCT = 75;
const RATE_HIGH_PCT = 90;

// The weekly window is slack for most of the week and only becomes the binding
// limit late in it, so it stays hidden until it is worth reading.
const WEEK_SHOW_PCT = 50;

// The Fable weekly limit is not in the payload; see usage-cache.cjs. A missing
// module must cost the segment, not the line. The variable is the opt-out that
// survives a git pull, which would restore a deleted module.
let usage = null;
if (process.env.CLAUDE_STATUS_BAR_USAGE !== 'off') {
  try {
    usage = require('./usage-cache.cjs');
  } catch {
    // Segment stays hidden.
  }
}

// Written by a SessionStart hook that pulls the config directory; see the README.
const PULL_STATE = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'state', 'pull.json');

/** Last path segment of a Windows or POSIX path, without a trailing separator. */
function basename(p) {
  return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
}

/**
 * Folder name of the main checkout when `dir` is the root of a linked worktree,
 * or null. A linked worktree's .git is a file such as
 * `gitdir: /src/my-app/.git/worktrees/fix-auth`. The path may be relative, and a
 * bare repository ends in `my-app.git/worktrees/...` or, laid out with a hidden
 * directory, `my-app/.bare/worktrees/...`.
 */
function mainCheckoutName(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, '.git'), 'utf8');
  } catch {
    // Absent, or a directory: not a linked worktree root.
    return null;
  }
  const found = /^gitdir:\s*(.+?)[\\/]+worktrees[\\/]+[^\\/]+[\\/]*\s*$/m.exec(text);
  if (!found) return null;
  const common = path.resolve(dir, found[1]);
  // A hidden git directory such as .git or .bare is named after its parent.
  const name = basename(common).replace(/\.git$/, '');
  return (!name || name.startsWith('.') ? basename(path.dirname(common)) : name) || null;
}

/** True when two names differ only in case and in `-`, `_`, `.` or spaces. */
function sameName(a, b) {
  const squash = (s) => String(s).toLowerCase().replace(/[-_.\s]/g, '');
  return squash(a) === squash(b);
}

/**
 * Project label: `folder`, `folder:worktree`, `folder (repo)` or
 * `folder (repo:worktree)`. The repo name from `origin` shows only when it
 * differs from the folder. Claude Code reports a worktree's own folder as
 * project_dir, whose name is the worktree name, so at a worktree root the main
 * checkout supplies the folder and the label matches the main checkout's.
 * Without a main checkout, a folder named like the worktree shows once.
 */
function projectLabel(workspace, cwd) {
  const dir = workspace?.project_dir || workspace?.current_dir || cwd;
  const main = workspace?.git_worktree && dir ? mainCheckoutName(dir) : null;
  const folder = main || basename(dir) || '~';
  const repo = workspace?.repo?.name && !sameName(workspace.repo.name, folder) ? workspace.repo.name : '';
  // With a main checkout found, a worktree named like it is still a worktree.
  const worktree =
    workspace?.git_worktree && (main || !sameName(workspace.git_worktree, folder)) ? workspace.git_worktree : '';

  const head = `${BOLD}${CYAN}${clamp(folder, MAX_PROJECT)}${RESET}`;
  const tree = worktree ? `:${clamp(worktree, MAX_PROJECT)}` : '';
  if (repo) return `${head} ${DIM}(${clamp(repo, MAX_PROJECT)}${tree})${RESET}`;
  return tree ? `${head}${DIM}${tree}${RESET}` : head;
}

/** `text` cut to `max` characters with `…`, counting code points so an emoji is never split. */
function clamp(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
}

/**
 * Git directory for `dir`: the nearest `.git` at or above it, following the
 * `gitdir:` pointer that a linked worktree or submodule keeps in a `.git` file.
 * Null outside a repository or when `dir` does not exist. As git does, it
 * resolves symlinks first, walks past a `.git` directory with no HEAD, and stops
 * at the first `.git` file.
 */
function gitDir(dir) {
  let current;
  try {
    current = fs.realpathSync.native(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    // Some virtual drives refuse realpath; walk the path as given.
    current = path.resolve(dir);
  }
  for (;;) {
    const entry = path.join(current, '.git');
    let stat = null;
    try {
      stat = fs.statSync(entry);
    } catch {
      // Not here; look one level up.
    }
    if (stat?.isDirectory() && fs.existsSync(path.join(entry, 'HEAD'))) return entry;
    if (stat?.isFile()) {
      try {
        const found = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(entry, 'utf8'));
        return found ? path.resolve(current, found[1]) : null;
      } catch {
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Branch segment for `dir`, or null outside a repository or when HEAD cannot be
 * read. A detached HEAD shows the short commit in yellow, because commits made
 * there are easy to lose.
 */
function branchSegment(dir, worktree) {
  const git = typeof dir === 'string' && dir ? gitDir(dir) : null;
  if (!git) return null;
  let head;
  try {
    head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
  } catch {
    return null;
  }
  // A SHA-1 or SHA-256 commit.
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(head)) return `${YELLOW}${head.slice(0, 7)}${RESET}`;
  const branch = /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1];
  // Names git forbids: a reftable repository's HEAD always reads `.invalid`, and
  // a control character would reach the terminal as a live escape code.
  if (!branch || /(^|\/)\.|[\x00-\x1f\x7f]/.test(branch)) return null;
  // Claude Code names a worktree's branch worktree-<name>, which only repeats
  // the worktree name already in the project label.
  if (worktree && (sameName(branch, worktree) || sameName(branch, `worktree-${worktree}`))) return null;
  return `${MAGENTA}${clamp(branch, MAX_PROJECT)}${RESET}`;
}

/** Context percentage, colored by how close it is to auto-compaction. */
function contextSegment(pct, contextWindowSize) {
  if (pct === null) {
    return `${DIM}--%${RESET}`;
  }
  const { warn, red } = contextThresholds(contextWindowSize);
  const color = pct >= red ? RED : pct >= warn ? YELLOW : GREEN;
  return `${color}${Math.round(pct)}%${RESET}`;
}

function limitPct(pct) {
  const color = pct >= RATE_HIGH_PCT ? RED : pct >= RATE_WARN_PCT ? YELLOW : DIM;
  return `${color}${Math.round(pct)}%${RESET}`;
}

/** Fable weekly percentage from the cached usage endpoint rows, or null when unknown. */
function fablePct() {
  const row = (usage?.readScoped() || []).find((r) => /fable/i.test(r.label));
  return row ? row.percent : null;
}

/** Subscription usage. Absent on API billing and before the first API response. */
function rateSegment(limits) {
  if (!limits) return null;
  const parts = [];
  const fiveHour = limits.five_hour?.used_percentage;
  const week = limits.seven_day?.used_percentage;
  const fable = fablePct();
  if (typeof fiveHour === 'number') parts.push(`${DIM}5h${RESET} ${limitPct(fiveHour)}`);
  if (typeof week === 'number' && week >= WEEK_SHOW_PCT) parts.push(`${DIM}7d${RESET} ${limitPct(week)}`);
  if (fable !== null) parts.push(`${DIM}Fable${RESET} ${limitPct(fable)}`);
  return parts.length ? parts.join(` ${DIM}·${RESET} `) : null;
}

/** `pull failed` when the last recorded pull of the config directory failed, else null. */
function pullSegment() {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(PULL_STATE, 'utf8'));
  } catch {
    // No record, or one being written: nothing to report.
    return null;
  }
  return state?.ok === false ? `${RED}pull failed${RESET}` : null;
}

function render(data) {
  const segments = [];

  // First, because the row is truncated from the right.
  const pull = pullSegment();
  if (pull) segments.push(pull);

  segments.push(projectLabel(data.workspace, data.cwd));

  // git_worktree describes the current directory, so the branch must come from
  // there too, or the rule that hides a worktree's own branch compares two checkouts.
  const branch = branchSegment(
    data.workspace?.current_dir || data.cwd || data.workspace?.project_dir,
    data.workspace?.git_worktree
  );
  if (branch) segments.push(branch);

  const model = data.model?.display_name;
  const effort = data.effort?.level;
  if (model) {
    segments.push(model + (effort ? ` ${DIM}${effort}${RESET}` : ''));
  }

  const used = data.context_window?.used_percentage;
  segments.push(contextSegment(typeof used === 'number' ? used : null, data.context_window?.context_window_size));

  const rate = rateSegment(data.rate_limits);
  if (rate) segments.push(rate);

  return segments.join('  ');
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  try {
    process.stdout.write(render(JSON.parse(input)) + '\n');
  } catch {
    // A blank status line beats a broken one, and nothing printed here would be actionable.
  }
});
