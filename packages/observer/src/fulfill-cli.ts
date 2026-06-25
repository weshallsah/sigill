/**
 * One-shot fulfiller — fulfils specific order IDs directly, bypassing the event
 * watcher. Useful to clear orders the daemon missed (e.g. placed while creds
 * were absent, or older than the public RPC's non-archive getLogs window).
 *
 *   pnpm exec tsx src/fulfill-cli.ts <orderId> [orderId...]
 *
 * Stop the daemon first so the two don't race on the same fulfillOrder tx.
 */
import { ethers } from "ethers";

import { config } from "./config";
import { SigillAbi } from "./abi";
import { fulfillOne } from "./fulfill";

const STATUS_PENDING = 0;

async function main() {
  const ids = process.argv.slice(2).map((s) => BigInt(s));
  if (ids.length === 0) throw new Error("usage: tsx src/fulfill-cli.ts <orderId> [orderId...]");

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const wallet = new ethers.Wallet(config.privateKey, provider);
  const sigill = new ethers.Contract(config.sigillAddress, SigillAbi, wallet) as unknown as ethers.Contract;

  console.log(`observer ${wallet.address}\nsigill   ${config.sigillAddress}\n`);

  for (const orderId of ids) {
    const order = await sigill.getOrder(orderId);
    const status = Number(order.status);
    if (order.observer.toLowerCase() !== wallet.address.toLowerCase()) {
      console.log(`[order #${orderId}] observer=${order.observer} != this wallet — skip`);
      continue;
    }
    if (status !== STATUS_PENDING) {
      console.log(`[order #${orderId}] status=${status} (not Pending) — already handled, skip`);
      continue;
    }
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
    console.log(`[order #${orderId}] done · result=${result}\n`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
