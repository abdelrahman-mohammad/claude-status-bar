// Where auto-compaction fires, as a percentage of the auto-compact window, which
// is what used_percentage measures against (Claude Code 2.1.336 and later).
//
// The status line input leaves that window out, and --autocompact, /autocompact
// and the autoCompactWindow setting are invisible to a status line command, so
// the window is worked out from the token count and its percentage.

const DEFAULT_PCT = 90;
// Tokens Claude Code keeps free for its reply. The compaction percentage applies to what is left.
const REPLY_RESERVE = 20_000;
// Without an override, compaction fires this many tokens before the reserve.
const COMPACT_BUFFER = 13_000;

/** The auto-compact window in tokens, or null when the input does not tell. */
function compactWindow({ used_percentage: pct, total_input_tokens: tokens, context_window_size: size }) {
  const full = size > 0 ? size : null;
  if (!(pct > 0 && tokens > 0)) return full;
  // The percentage is rounded, so a full-size window can come out larger than the model's.
  const derived = (tokens * 100) / pct;
  return full ? Math.min(derived, full) : derived;
}

function overridePct() {
  const pct = parseFloat(process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  return pct >= 1 && pct <= 100 ? pct : null;
}

/** Yellow and red points for `used_percentage` in the `context_window` object of the status line input. */
function contextThresholds(contextWindow) {
  const window = compactWindow(contextWindow);
  const override = overridePct();
  let red = override ?? DEFAULT_PCT;
  if (window > REPLY_RESERVE + COMPACT_BUFFER) {
    const usable = window - REPLY_RESERVE;
    // An override can only move compaction earlier than its default point.
    const latest = ((usable - COMPACT_BUFFER) / window) * 100;
    red = Math.min(override === null ? DEFAULT_PCT : (override * usable) / window, latest);
  }
  return { warn: Math.max(red - 20, red / 2), red };
}

module.exports = { contextThresholds };
