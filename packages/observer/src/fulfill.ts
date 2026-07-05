import { ethers } from "ethers";

import { config } from "./config";
import { PRODUCT_MAP, purchaseGiftCard } from "./giftcard";
import { aesEncrypt, aesKeyToBigInt, generateAesKey } from "./crypto";
import { uploadToIpfs } from "./ipfs";
import { encrypt128, userDecryptHandle } from "./fhe";

const FHE_RETRY = 10;
const FHE_DELAY_MS = 3_000;

const FHE_GAS_LIMIT = 1_800_000n;

async function tryDecrypt(
  wallet: ethers.Wallet,
  handle: bigint,
): Promise<bigint | null> {
  for (let i = 1; i <= FHE_RETRY; i++) {
    try {
      const result = await userDecryptHandle(wallet, handle, config.sigillAddress);
      if (result !== undefined && result !== null) return result;
    } catch {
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

  let code: string;
  try {
    code = await purchaseGiftCard(product.productId, product.unitPrice, orderId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`${prefix} gift-card purchase failed — rejecting: ${reason}`);
    // PRIVACY: generic reason, details stay local
    const tx = await sigill.rejectOrder(orderId, "provider error", { gasLimit: FHE_GAS_LIMIT });
    await tx.wait();
    return false;
  }

  const aesKey = generateAesKey();
  const payload = aesEncrypt(code, aesKey);
  const cid = await uploadToIpfs(payload, orderId);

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
