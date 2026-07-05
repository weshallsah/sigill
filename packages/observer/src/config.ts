import dotenv from "dotenv";

// Next.js-style: .env.local (gitignored, real values) takes precedence over .env.
dotenv.config({ path: ".env.local" });
dotenv.config();

function req(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`${key} env var required — copy .env.example to .env and fill it in`);
  return v;
}

function opt(key: string, fallback: string): string {
  return process.env[key] ?? fallback;
}

export const config = {
  privateKey: req("OBSERVER_PRIVATE_KEY"),
  // Ethereum Sepolia (chainId 11155111) — Zama FHEVM relayer is deployed here.
  rpcUrl: req("SEPOLIA_RPC_URL"),
  chainId: 11155111,
  sigillAddress: req("SIGILL_ADDRESS") as `0x${string}`,
  cUSDCAddress: req("CUSDC_ADDRESS") as `0x${string}`,
  // Flat fee per order in USDC base units (6 dec), used when self-registering.
  observerFees: BigInt(opt("OBSERVER_FEES", "0")),
  pollIntervalMs: Number(opt("POLL_INTERVAL_MS", "10000")),
  // Max span (in blocks) of a single getLogs/queryFilter call. Rate-limited
  // providers cap this hard — Alchemy's free tier rejects ranges wider than
  // 10 blocks with JSON-RPC error -32600. Backfills and restart-after-downtime
  // are chunked into windows this size so a large fromBlock→head gap can never
  // wedge the poll loop. Raise it on a paid endpoint with a wider getLogs limit.
  maxBlockRange: BigInt(opt("MAX_BLOCK_RANGE", "10")),
  explorer: "https://sepolia.etherscan.io",
} as const;
