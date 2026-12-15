// Agent planning and synthesis can take longer than ordinary gateway requests.
const configured = Number(process.env.AXON_AGENT_TIMEOUT_MS);
export const AGENT_TIMEOUT_MS = Number.isFinite(configured) && configured >= 1000
  ? Math.min(600_000, Math.floor(configured)) : 180_000;
