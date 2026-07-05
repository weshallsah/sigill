import { ethers } from "ethers";

import { config } from "./config";
import { SigillAbi } from "./abi";
import { getInstance } from "./fhe";
import { fulfillOne } from "./fulfill";

const MIN_BOND = ethers.parseEther("0.01");
const STATUS_PENDING = 0;

async function queryFilterChunked(
  contract: ethers.Contract,
  event: ethers.ContractEventName,
  fromBlock: bigint,
  toBlock: bigint,
  maxRange: bigint,
): Promise<(ethers.EventLog | ethers.Log)[]> {
  const out: (ethers.EventLog | ethers.Log)[] = [];
  for (let start = fromBlock; start <= toBlock; start += maxRange) {
    const end = start + maxRange - 1n < toBlock ? start + maxRange - 1n : toBlock;
    out.push(...(await contract.queryFilter(event, Number(start), Number(end))));
  }
  return out;
}

async function main() {
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const wallet = new ethers.Wallet(config.privateKey, provider);
  const sigill = new ethers.Contract(config.sigillAddress, SigillAbi, wallet) as unknown as ethers.Contract;

  console.log("╔═════════════════════════════════════════════════╗");
  console.log("║   Sigill observer daemon                         ║");
  console.log("╚═════════════════════════════════════════════════╝");
  console.log(`  network  : eth-sepolia`);
  console.log(`  observer : ${wallet.address}`);
  console.log(`  sigill   : ${config.sigillAddress}`);
  console.log(`  cUSDC    : ${config.cUSDCAddress}`);

  let bond: bigint = await sigill.getObserverBondAmount(wallet.address);
  if (bond < MIN_BOND) {
    console.log(`  bond     : not bonded — self-registering (${ethers.formatEther(MIN_BOND)} ETH, fee=${config.observerFees})…`);
    try {
      const tx = await sigill.registerObserver(config.observerFees, { value: MIN_BOND });
      console.log(`  bond     : register tx ${tx.hash} — waiting…`);
      await tx.wait();
      bond = await sigill.getObserverBondAmount(wallet.address);
    } catch (err: unknown) {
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

  console.log(`  unwrap   : official two-step oracle flow (no daemon role)`);

  console.log("  fhevm    : initialising…");
  await getInstance();
  console.log("  fhevm    : ready\n");

  let fromBlock = process.env.FROM_BLOCK
    ? BigInt(process.env.FROM_BLOCK)
    : BigInt(await provider.getBlockNumber());

  console.log(`[observer] watching from block ${fromBlock}, polling every ${config.pollIntervalMs}ms\n`);

  const inflight = new Set<string>();

  let stopping = false;
  process.on("SIGINT", () => {
    console.log("\n[observer] SIGINT — will exit after current iteration");
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  const HEAD_LAG_BLOCKS = 3n;

  while (!stopping) {
    try {
      const head = BigInt(await provider.getBlockNumber());
      const latest = head > HEAD_LAG_BLOCKS ? head - HEAD_LAG_BLOCKS : head;
      if (latest >= fromBlock) {
        // ── OrderInProccessed / OrderInQueued → fulfil gift-card order ─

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
    throw new Error("FHE decrypt pending — retry");
  }
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

main().catch((err) => {
  console.error("[observer] fatal:", err);
  process.exit(1);
});
