import { ethers } from "ethers";

import { config } from "./config";
import { PRODUCT_MAP, purchaseGiftCard } from "./giftcard";
import { aesEncrypt, aesKeyToBigInt, generateAesKey } from "./crypto";
import { uploadToIpfs } from "./ipfs";
import { encrypt128, userDecryptHandle } from "./fhe";

const FHE_RETRY = 10;
const FHE_DELAY_MS = 3_000;

// The Sepolia public RPC can return CALL_EXCEPTION on estimateGas for FHE
// transactions even when the call would succeed. Hardcode a gas ceiling so
// ethers skips estimateGas entirely. The new Sigill's `_fulfillOrder` is
// significantly heavier than the legacy one (extra FHE sub for the platform
// fee split, a second transferEncrypted to the protocol vault, and an O(n)
// shuffle of the completeness rosters) — 800k OOG'd silently with
// data=null, reason=null. 1.8M is well clear of the worst case observed
// (~795k) plus headroom for queue growth.
const FHE_GAS_LIMIT = 1_800_000n;

// Order handles (encProductId / encPaid) are ACL-granted to the observer by the
// Sigill contract, so userDecrypt must name Sigill as the holding contract.
async function tryDecrypt(
  wallet: ethers.Wallet,
  handle: bigint,
): Promise<bigint | null> {
  for (let i = 1; i <= FHE_RETRY; i++) {
    try {
      const result = await userDecryptHandle(wallet, handle, config.sigillAddress);
      if (result !== undefined && result !== null) return result;
    } catch {
      // The relayer/KMS may still be processing; retry until it resolves.
    }
    if (i < FHE_RETRY) await new Promise((r) => setTimeout(r, FHE_DELAY_MS));
  }
  return null;
}

type Sigill = ethers.Contract;

type OrderView = {
  buyer: string;
  observer: string;
  encProductId: bigint;
  encPaid: bigint;
  status: number;
};

export async function fulfillOne(
  orderId: bigint,
  order: OrderView,
  sigill: Sigill,
  wallet: ethers.Wallet,
): Promise<true | false | null> {
  const prefix = `[order #${orderId}]`;

  const pid = await tryDecrypt(wallet, order.encProductId);
  const paid = await tryDecrypt(wallet, order.encPaid);
  if (pid === null || paid === null) {
    console.log(`${prefix} FHE decrypt pending — will retry next loop`);
    return null;
  }

  const product = PRODUCT_MAP[Number(pid)];
  if (!product) {
    console.log(`${prefix} unknown productId ${pid} — rejecting`);
    const tx = await sigill.rejectOrder(orderId, "unknown product", { gasLimit: FHE_GAS_LIMIT });
    await tx.wait();
    return false;
  }

  const expected = BigInt(product.unitPrice) * 1_000_000n;
  if (paid < expected) {
    console.log(`${prefix} paid=${paid} < expected=${expected} — rejecting`);
    const tx = await sigill.rejectOrder(orderId, "payment below product price", { gasLimit: FHE_GAS_LIMIT });
    await tx.wait();
    return false;
  }

  console.log(`${prefix} product=${product.label}, paid=${Number(paid) / 1e6} USDC`);

  // The Reloadly purchase is the one step that talks to an external provider.
  // A failure here (bad/expired creds → 401, provider outage, out-of-stock,
  // undeliverable product) is NOT something retrying the same order will fix,
  // so we reject the order on-chain — refunding the buyer — rather than
  // looping forever with the funds held Pending. Genuinely transient FHE
  // decrypt gaps are handled above via the `null` retry path and never reach
  // here.
  let code: string;
  try {
    code = await purchaseGiftCard(product.productId, product.unitPrice, orderId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`${prefix} gift-card purchase failed — rejecting: ${reason}`);
    // Reloadly can return multi-line JSON error bodies; the on-chain reason
    // string should stay short and single-line.
    const onChainReason = `provider error: ${reason}`.replace(/\s+/g, " ").slice(0, 200);
    const tx = await sigill.rejectOrder(orderId, onChainReason, { gasLimit: FHE_GAS_LIMIT });
    await tx.wait();
    return false;
  }

  const aesKey = generateAesKey();
  const payload = aesEncrypt(code, aesKey);
  const cid = await uploadToIpfs(payload, orderId);

  // Encrypt the 128-bit AES key bound to (Sigill, observer) — the handle is
  // consumed by fulfillOrder via FHE.fromExternal(handle, proof) and the tx is
  // sent by this observer wallet, so both bindings must match.
  const { handle, inputProof } = await encrypt128(
    config.sigillAddress,
    wallet.address,
    aesKeyToBigInt(aesKey),
  );

  const tx = await sigill.fulfillOrder(orderId, handle, inputProof, cid, { gasLimit: FHE_GAS_LIMIT });
  const receipt = await tx.wait();
  console.log(`${prefix} fulfilled · tx=${tx.hash} · gasUsed=${receipt?.gasUsed}`);
  return true;
}
