/**
 * Synchronous queries from Catalog to Ordering (API composition).
 *
 * Revenue is computed from permits, which only Ordering has. The ranger dashboard asks Ordering for it
 * over its internal HTTP API (reachable on the Docker network only, never through the gateway).
 * The call has a short timeout and degrades gracefully: if Ordering is slow or down, the dashboard still
 * loads, with revenue reported as unknown (null) instead of the whole request failing.
 */
const ORDERING_URL = process.env.ORDERING_URL || 'http://ordering:3000';
const TIMEOUT_MS = Number(process.env.ORDERING_TIMEOUT_MS) || 1000;

/**
 * @param {string[]} trailIds
 * @returns {Promise<Map<string, number> | null>} Revenue per trail id, or null if Ordering didn't answer.
 */
exports.fetchRevenueByTrail = async (trailIds) => {
  if (trailIds.length === 0) return new Map();
  try {
    const response = await fetch(
      `${ORDERING_URL}/internal/revenue-summary?trailIds=${trailIds.join(',')}`,
      { signal: AbortSignal.timeout(TIMEOUT_MS) }
    );
    if (!response.ok) throw new Error(`status ${response.status}`);
    const { data } = await response.json();
    return new Map(Object.entries(data.revenue));
  } catch (err) {
    console.warn(
      `[catalog] revenue unavailable from Ordering, returning null: ${err.message}`
    );
    return null;
  }
};
