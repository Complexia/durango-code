// Why a paired machine can't be reached, in words. Durango returns the host's
// registry status with every controller relay ticket ({ online, lastSeenAt,
// signedOutAt }), so instead of a bare "unreachable" the app can say the
// machine is signed out of Durango Code, or offline since when. Pure, for tests.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5 min ago", "3 h ago", "2 days ago"; null for a missing or bad time. */
export const formatAgo = (iso, now = Date.now()) => {
  const at = Date.parse(iso ?? '');
  if (!Number.isFinite(at)) return null;
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  const days = Math.floor(elapsed / DAY);
  return `${days} day${days === 1 ? '' : 's'} ago`;
};

/** The relay ticket's `host` field, validated; null when absent (older Durango). */
export const sanitizeRelayHostStatus = (value) => {
  if (!value || typeof value !== 'object') return null;
  const time = (field) => (typeof field === 'string' && Number.isFinite(Date.parse(field)) ? field : null);
  return {
    online: value.online === true,
    lastSeenAt: time(value.lastSeenAt),
    signedOutAt: time(value.signedOutAt),
  };
};

/**
 * Why `name` can't be reached given its relay status, or null when the status
 * doesn't explain it (online, or unknown). `reason` is 'signed_out' | 'offline'.
 */
export const describeRelayHostUnavailable = (name, host, now = Date.now()) => {
  if (!host || host.online) return null;
  const machine = name || 'That machine';
  if (host.signedOutAt) {
    const when = formatAgo(host.signedOutAt, now);
    return {
      reason: 'signed_out',
      message: `${machine} is signed out of Durango Code${when ? ` (its sign-in ran out ${when})` : ''}. Sign in to Durango Code on ${machine} to reach it again.`,
    };
  }
  const seen = formatAgo(host.lastSeenAt, now);
  return {
    reason: 'offline',
    message: `${machine} isn't connected to Durango${seen ? ` (last seen ${seen})` : ''}. Durango Code may be closed there, or the machine asleep or offline.`,
  };
};
