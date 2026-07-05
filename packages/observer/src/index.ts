import { ethers } from "ethers";

import { config } from "./config";
import { CUsdcAbi, SigillAbi } from "./abi";
import { getInstance, userDecryptHandle } from "./fhe";
import { fulfillOne } from "./fulfill";

const MIN_BOND = ethers.parseEther("0.01");
const STATUS_PENDING = 0;

/**
 * Run `queryFilter` across [fromBlock, toBlock] in windows of at most
 * `maxRange` blocks, concatenating the results. Rate-limited RPC providers cap
 * a single getLogs call to a small span (Alchemy's free tier: 10 blocks, error
 * -32600 otherwise), so backfills and restart-after-downtime — where the
 * fromBlock→head gap can be hundreds of blocks — must be chunked or the poll
 * loop wedges on a range it can never satisfy.
 */
async function queryFilterChunked(
  contract: ethers.Contract,
  event: ethers.ContractEventName,
  fromBlock: bigint,
  toBlock: bigint,
  maxRange: bigint,
): Promise<(ethers.EventLog | ethers.Log)[]> {
  const out: (ethers.EventLog | ethers.Log)[] = [];
  for (let start = fromBlock; start <= toBlock; start += maxRange) {
    // Inclusive window: [start, start+maxRange-1] spans maxRange blocks.
    const end = start + maxRange - 1n < toBlock ? start + maxRange - 1n : toBlock;
    out.push(...(await contract.queryFilter(event, Number(start), Number(end))));
  }
  return out;
}

async function main() {
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const wallet = new ethers.Wallet(config.privateKey, provider);
  const sigill = new ethers.Contract(config.sigillAddress, SigillAbi, wallet) as unknown as ethers.Contract;
  const cUSDC = new ethers.Contract(config.cUSDCAddress, CUsdcAbi, wallet) as unknown as ethers.Contract;

  console.log("╔═════════════════════════════════════════════════╗");
  console.log("║   Sigill observer daemon                         ║");
  console.log("╚═════════════════════════════════════════════════╝");
  console.log(`  network  : eth-sepolia`);
  console.log(`  observer : ${wallet.address}`);
  console.log(`  sigill   : ${config.sigillAddress}`);
  console.log(`  cUSDC    : ${config.cUSDCAddress}`);

  // Are we bonded on this Sigill? If not, self-register (post the bond) so the
  // operator never has to run the hardhat task by hand. The bond read below is
  // itself the "already registered" guard: registerObserver has no on-chain
  // idempotency check, so calling it while already bonded would post a *second*
  // bond and duplicate this observer in the queue. We only send the tx when the
  // read shows bond < MIN_BOND.
  let bond: bigint = await sigill.getObserverBondAmount(wallet.address);
  if (bond < MIN_BOND) {
    console.log(`  bond     : not bonded — self-registering (${ethers.formatEther(MIN_BOND)} ETH, fee=${config.observerFees})…`);
    try {
      const tx = await sigill.registerObserver(config.observerFees, { value: MIN_BOND });
      console.log(`  bond     : register tx ${tx.hash} — waiting…`);
      await tx.wait();
      bond = await sigill.getObserverBondAmount(wallet.address);
    } catch (err: unknown) {
      // A concurrent instance (or a future contract with an idempotency guard)
      // may make this revert with "already registered" — treat as success if
      // the on-chain bond is now sufficient; otherwise it's a real failure.
      const msg = err instanceof Error ? err.message : String(err);
      bond = await sigill.getObserverBondAmount(wallet.address);
      if (bond < MIN_BOND) {
        console.error(`\n  ✗ self-registration failed and observer still not bonded: ${msg}\n`);
        process.exit(1);
      }
      console.log(`  bond     : already registered elsewhere — reusing existing bond`);
    }
  }
  console.log(`  bond     : ${ethers.formatEther(bond)} ETH ✓`);

  // Sanity: are we the cUSDC unwrapper? If so, we also finalise unwrap
  // requests from buyers as they come in. If not, we only process orders.
  const unwrapperOnChain: string = await cUSDC.unwrapper();
  const isUnwrapper = unwrapperOnChain.toLowerCase() === wallet.address.toLowerCase();
  console.log(
    `  unwrapper: ${isUnwrapper ? "this wallet ✓" : `${unwrapperOnChain} (not us — skipping unwrap watch)`}`,
  );

  // Init the Zama FHEVM relayer instance once (singleton, no on-chain permit —
  // decrypt authorization is a per-request EIP-712 signed by this wallet).
  console.log("  fhevm    : initialising…");
  await getInstance();
  console.log("  fhevm    : ready\n");

  // Start at the current head — only new orders placed after boot are picked
  // up. Orders placed during downtime stay Pending until their deadline and
  // the buyer can `refund()`.
  // FROM_BLOCK lets you backfill orders placed while the daemon was down
  // (e.g. fulfilment failed before creds were set). Defaults to chain head.
  let fromBlock = process.env.FROM_BLOCK
    ? BigInt(process.env.FROM_BLOCK)
    : BigInt(await provider.getBlockNumber());

  console.log(`[observer] watching from block ${fromBlock}, polling every ${config.pollIntervalMs}ms\n`);

  // Track orders we've already *attempted* to fulfill this session — avoids
  // firing a duplicate tx while the first is still mining. We still re-check
  // on-chain status inside processEvent so restarts work correctly.
  const inflight = new Set<string>();

  let stopping = false;
  process.on("SIGINT", () => {
    console.log("\n[observer] SIGINT — will exit after current iteration");
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  // Lag the queryFilter `toBlock` by a few blocks. Sepolia's public RPC
  // load-balances across replicas: getBlockNumber may hit one replica that's
  // 1-2 blocks ahead of the one queryFilter lands on, which then rejects with
  // "block range extends beyond current head block". A small confirmation
  // depth absorbs the drift; we still see new orders within ~10s of placement.
  const HEAD_LAG_BLOCKS = 3n;

  while (!stopping) {
    try {
      const head = BigInt(await provider.getBlockNumber());
      const latest = head > HEAD_LAG_BLOCKS ? head - HEAD_LAG_BLOCKS : head;
      if (latest >= fromBlock) {
        // ── OrderInProccessed / OrderInQueued → fulfil gift-card order ─
        // Sigill emits the former when the relay had a free slot, the
        // latter when the buyer is waitlisted. Either way, this observer
        // wallet is on the hook if it matches the order's `observer` arg.
        const activeFilter = sigill.filters.OrderInProccessed!();
        const queuedFilter = sigill.filters.OrderInQueued!();
        const [activeEvents, queuedEvents] = await Promise.all([
          queryFilterChunked(sigill, activeFilter, fromBlock, latest, config.maxBlockRange),
          queryFilterChunked(sigill, queuedFilter, fromBlock, latest, config.maxBlockRange),
        ]);
        for (const ev of [...activeEvents, ...queuedEvents]) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const args = (ev as any).args as {
            orderId: bigint;
            buyer: string;
            observer: string;
          } | undefined;
          if (!args) continue;
          if (args.observer.toLowerCase() !== wallet.address.toLowerCase()) continue;

          const key = `order:${args.orderId}`;
          if (inflight.has(key)) continue;
          inflight.add(key);

          try {
            await processEvent(args.orderId, sigill, wallet);
          } catch (err) {
            console.error(`[order #${args.orderId}] failed:`, err instanceof Error ? err.message : err);
            inflight.delete(key);
          }
        }

        // ── UnwrapRequested → finalise pending unwrap ────────────────
        if (isUnwrapper) {
          const unwrapFilter = cUSDC.filters.UnwrapRequested!();
          const unwrapEvents = await queryFilterChunked(cUSDC, unwrapFilter, fromBlock, latest, config.maxBlockRange);
          for (const ev of unwrapEvents) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const args = (ev as any).args as
              | { unwrapId: bigint; from: string; encAmountHandle: bigint }
              | undefined;
            if (!args) continue;

            const key = `unwrap:${args.unwrapId}`;
            if (inflight.has(key)) continue;
            inflight.add(key);

            try {
              await processUnwrap(args.unwrapId, BigInt(args.encAmountHandle), args.from, cUSDC, wallet);
            } catch (err) {
              console.error(`[unwrap #${args.unwrapId}] failed:`, err instanceof Error ? err.message : err);
              inflight.delete(key);
            }
          }
        }

        fromBlock = latest + 1n;
      }
    } catch (err) {
      console.error("[observer] loop error:", err instanceof Error ? err.message : err);
    }

    if (!stopping) await sleep(config.pollIntervalMs);
  }

  console.log("[observer] stopped");
}

async function processEvent(
  orderId: bigint,
  sigill: ethers.Contract,
  wallet: ethers.Wallet,
) {
  const order = await sigill.getOrder(orderId);
  const status = Number(order.status);
  if (status !== STATUS_PENDING) return; // already handled (fulfilled / rejected / refunded)

  const result = await fulfillOne(
    orderId,
    {
      buyer: order.buyer,
      observer: order.observer,
      encProductId: BigInt(order.encProductId),
      encPaid: BigInt(order.encPaid),
      status,
    },
    sigill,
    wallet,
  );
  if (result === null) {
    // FHE network hasn't produced plaintexts yet. Drop from inflight so the
    // next loop iteration retries this order.
    throw new Error("FHE decrypt pending — retry");
  }
}

async function processUnwrap(
  unwrapId: bigint,
  handle: bigint,
  recipient: string,
  cUSDC: ethers.Contract,
  wallet: ethers.Wallet,
) {
  const prefix = `[unwrap #${unwrapId}]`;
  console.log(`${prefix} requested by ${recipient} — decrypting handle…`);

  // The unwrap debit handle is ACL-granted to the unwrapper by the cUSDC
  // contract, so userDecrypt must name cUSDC as the holding contract.
  let plain: bigint | null = null;
  for (let i = 1; i <= 10; i++) {
    try {
      const result = await userDecryptHandle(wallet, handle, config.cUSDCAddress);
      if (result !== undefined && result !== null) {
        plain = result;
        break;
      }
    } catch {
      // The relayer/KMS may still be processing; retry until it resolves.
    }
    if (i < 10) await new Promise((r) => setTimeout(r, 3_000));
  }
  if (plain === null) throw new Error("decryption pending — retry next loop");

  console.log(`${prefix} plain = ${Number(plain) / 1e6} USDC, submitting claim…`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx = await (cUSDC as any).claimUnwrap(unwrapId, plain, { gasLimit: 400_000n });
  const rc = await tx.wait();
  console.log(`${prefix} claimed · tx=${tx.hash} · gasUsed=${rc?.gasUsed}`);
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

main().catch((err) => {
  console.error("[observer] fatal:", err);
  process.exit(1);
});
