/**
 * End-to-end test of the Sigill confidential-checkout flow with cUSDC payment.
 *
 * The older, lighter-narrative companion to e2e-cusdc-v3.ts. Both drive the
 * same on-chain surface (quoteOrder → approve → confirmOrder → fulfillOrder →
 * unwrap); v3 adds the explicit tamper / fee-split commentary. v2's original
 * one-shot `placeOrder` was removed from the contract when the flow split into
 * quote-then-confirm, so this script now follows the two-step path too.
 *
 * Runs under @fhevm/hardhat-plugin (the hardhat `fhevm` object):
 *   - one fhevm.initializeCLIApi() bootstraps the relayer on a live network.
 *   - fhevm.createEncryptedInput(contractAddress, userAddress).addXX(v).encrypt()
 *       → { handles, inputProof }.
 *   - fhevm.userDecryptEuint(FhevmType.euintXX, handleBytes32, contractAddress, signer)
 *       reads a handle the signer holds ACL on.
 */
import hre from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { FhevmTypeEuint } from "@fhevm/hardhat-plugin";

import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

import { purchaseGiftCard, PRODUCT_MAP } from "./giftcard";
import {
  generateAesKey,
  aesKeyToBigInt,
  bigIntToAesKey,
  aesEncrypt,
  aesDecrypt,
} from "./crypto";
import { uploadToIpfs, fetchFromIpfs } from "./ipfs";

const SUPPORTED_NETWORKS: Record<string, number> = {
  "eth-sepolia": 11155111,
  "arb-sepolia": 421614,
};

const NETWORK_TO_EXPLORER: Record<string, string> = {
  "eth-sepolia": "https://sepolia.etherscan.io",
  "arb-sepolia": "https://sepolia.arbiscan.io",
};

// Contract handles are emitted/returned as uint256; userDecryptEuint needs a
// bytes32. cUSDC balance/allowance reads already return bytes32 hex. Normalise.
function toBytes32(handle: bigint | string): string {
  if (typeof handle === "string") {
    return hre.ethers.zeroPadValue(handle, 32);
  }
  return "0x" + handle.toString(16).padStart(64, "0");
}

async function tryUserDecrypt(
  fhevmType: FhevmTypeEuint,
  contractAddress: string,
  signer: HardhatEthersSigner,
  handle: bigint | string,
  tries = 10,
  delayMs = 5000,
): Promise<bigint | null> {
  for (let i = 1; i <= tries; i++) {
    try {
      const result = await hre.fhevm.userDecryptEuint(
        fhevmType,
        toBytes32(handle),
        contractAddress,
        signer,
      );
      if (result !== undefined && result !== null) return BigInt(result);
    } catch (err) {
      // Swallow — likely "not yet decryptable" while the relayer catches up.
      if (i === tries) {
        console.log(`  userDecrypt failed after ${tries} tries:`, err);
      }
    }
    if (i < tries) {
      console.log(`  FHE network processing... (${i}/${tries})`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return null;
}

async function main() {
  const { ethers, fhevm, network } = hre;

  const chainId = SUPPORTED_NETWORKS[network.name];
  if (chainId === undefined) {
    throw new Error(
      `This script runs on a Zama FHEVM testnet (${Object.keys(
        SUPPORTED_NETWORKS,
      ).join(", ")}); got: ${network.name}`,
    );
  }

  const explorer = NETWORK_TO_EXPLORER[network.name];
  const txLink = (hash: string) => `  ${explorer}/tx/${hash}`;

  // Required once before any FHE op on a live network (relayer bootstrap).
  await fhevm.initializeCLIApi();

  const signers = await ethers.getSigners();
  if (signers.length < 2) {
    throw new Error(
      "Need both PRIVATE_KEY (buyer) and OBSERVER_PRIVATE_KEY set in .env",
    );
  }
  const buyer = signers[0];
  const observer = signers[1];

  console.log("╔══════════════════════════════════════════╗");
  console.log("║   Sigill — cUSDC E2E Flow (Zama FHEVM)   ║");
  console.log("╚══════════════════════════════════════════╝");
  console.log(`Network : ${network.name} (${chainId})`);
  console.log(`Buyer   : ${buyer.address}`);
  console.log(`Observer: ${observer.address}\n`);

  // ── 1. Resolve USDC ───────────────────────────────────
  const usdcAddress = process.env.USDC_ADDRESS;
  if (!usdcAddress) {
    throw new Error(
      "USDC_ADDRESS env var required. Deploy MockUSDC first: npx hardhat deploy-usdc",
    );
  }
  console.log(`① Using USDC at ${usdcAddress}`);
  const usdc = await ethers.getContractAt(
    [
      "function balanceOf(address) view returns (uint256)",
      "function approve(address,uint256) returns (bool)",
      "function mint(address,uint256)",
    ],
    usdcAddress,
  );
  let buyerUsdcBalance = await usdc.balanceOf(buyer.address);
  if (buyerUsdcBalance < 50_000_000n) {
    console.log(
      `  Buyer has ${
        Number(buyerUsdcBalance) / 1e6
      } USDC, minting 1000 from the mock...`,
    );
    await (
      await (usdc.connect(buyer) as any).mint(buyer.address, 1000_000_000n)
    ).wait();
    buyerUsdcBalance = await usdc.balanceOf(buyer.address);
  }
  console.log(`  Buyer USDC: ${Number(buyerUsdcBalance) / 1e6}\n`);

  // ── 2. Deploy cUSDC + Sigill ──────────────────────────
  console.log("② Deploying ConfidentialERC20 (cUSDC)...");
  const CFactory = await ethers.getContractFactory("ConfidentialERC20");
  const cUSDC = await CFactory.connect(buyer).deploy(
    usdcAddress,
    observer.address,
    "Confidential USDC",
    "cUSDC",
  );
  await cUSDC.waitForDeployment();
  const cUSDCAddress = await cUSDC.getAddress();
  console.log(`  cUSDC: ${cUSDCAddress}`);

  console.log("  Deploying Sigill...");
  const SigillFactory = await ethers.getContractFactory("Sigill");
  const sigill = await SigillFactory.connect(buyer).deploy(cUSDCAddress);
  await sigill.waitForDeployment();
  const sigillAddress = await sigill.getAddress();
  console.log(`  Sigill: ${sigillAddress}\n`);

  // ── 3. Admin activates product + registers observer ───
  const PRODUCT_ID = 1n;
  console.log(`③ Admin activates product #${PRODUCT_ID}, observer bonds (0.01 ETH)...`);
  await (await (sigill.connect(buyer) as any).setProductActive(PRODUCT_ID, true)).wait();
  const regTx = await (sigill.connect(observer) as any).registerObserver(0n, {
    value: ethers.parseEther("0.01"),
  });
  await regTx.wait();
  console.log(`  Tx: ${regTx.hash}`);
  console.log(txLink(regTx.hash));
  console.log();

  // ── 4. Buyer wraps USDC → cUSDC ───────────────────────
  const WRAP_AMOUNT = 50_000_000n; // 50 USDC (6 decimals)
  const PAY_AMOUNT = 10_000_000n; // 10 USDC for the gift card

  console.log(`④ Buyer wraps ${WRAP_AMOUNT / 1_000_000n} USDC → cUSDC...`);
  await (
    await (usdc.connect(buyer) as any).approve(cUSDCAddress, WRAP_AMOUNT)
  ).wait();
  await (await (cUSDC.connect(buyer) as any).wrap(WRAP_AMOUNT)).wait();
  console.log("  Wrapped\n");

  // ── 5. Buyer quotes the order ─────────────────────────
  //      quoteOrder takes externalEuint64 for both productId and amount under a
  //      single inputProof, bound to (Sigill, buyer).
  console.log("⑤ Buyer requests a quote (productId=1, amount=10 USDC)...");
  const encQuote = await fhevm
    .createEncryptedInput(sigillAddress, buyer.address)
    .add64(PRODUCT_ID)
    .add64(PAY_AMOUNT)
    .encrypt();

  const quoteTx = await (sigill.connect(buyer) as any).quoteOrder(
    encQuote.handles[0],
    observer.address,
    encQuote.handles[1],
    encQuote.inputProof,
  );
  const quoteReceipt = await quoteTx.wait();

  let pendingId: bigint | undefined;
  let expectedTotalHandle: bigint | undefined;
  for (const log of quoteReceipt!.logs) {
    try {
      const parsed = sigill.interface.parseLog({
        topics: log.topics as string[],
        data: log.data,
      });
      if (parsed?.name === "OrderQuoted") {
        pendingId = parsed.args.pendingId;
        expectedTotalHandle = BigInt(parsed.args.expectedTotalHandle);
        break;
      }
    } catch {
      /* not a Sigill event */
    }
  }
  if (pendingId === undefined || expectedTotalHandle === undefined) {
    throw new Error("quoteOrder tx emitted no OrderQuoted event");
  }
  console.log(`  pendingId=${pendingId}, quote tx: ${quoteTx.hash}`);
  console.log(txLink(quoteTx.hash));

  // Buyer decrypts the contract-computed total to approve exactly that.
  const quotedTotal = await tryUserDecrypt(
    FhevmType.euint64,
    sigillAddress,
    buyer,
    expectedTotalHandle,
  );
  if (quotedTotal === null) {
    throw new Error("Failed to decrypt quoted total — FHE network delay?");
  }
  console.log(`  Quoted total: ${Number(quotedTotal) / 1e6} USDC\n`);

  // ── 6. Buyer approves cUSDC for the quoted total, then confirms ──
  console.log("⑥ Buyer approves Sigill for the quoted total (encrypted)...");
  const encApprove = await fhevm
    .createEncryptedInput(cUSDCAddress, buyer.address)
    .add64(quotedTotal)
    .encrypt();
  await (
    await (cUSDC.connect(buyer) as any)["approve(address,bytes32,bytes)"](
      sigillAddress,
      encApprove.handles[0],
      encApprove.inputProof,
    )
  ).wait();

  console.log("  Confirming order...");
  const confirmTx = await (sigill.connect(buyer) as any).confirmOrder(pendingId);
  const confirmReceipt = await confirmTx.wait();

  // Sigill emits OrderInProccessed (active) or OrderInQueued (queued behind
  // another order for the same observer). Either carries `orderId`.
  const ORDER_EVENTS = new Set(["OrderInProccessed", "OrderInQueued"]);
  let orderId: bigint | undefined;
  for (const log of confirmReceipt!.logs) {
    try {
      const parsed = sigill.interface.parseLog({
        topics: log.topics as string[],
        data: log.data,
      });
      if (parsed && ORDER_EVENTS.has(parsed.name)) {
        orderId = parsed.args.orderId;
        break;
      }
    } catch {
      /* not a Sigill event */
    }
  }
  if (orderId === undefined) {
    throw new Error("confirmOrder tx emitted no OrderInProccessed/OrderInQueued");
  }
  console.log(`  Order #${orderId} placed — Tx: ${confirmTx.hash}`);
  console.log(txLink(confirmTx.hash));

  // Public RPC may have replica lag — retry the order read.
  let orderData: any;
  for (let i = 1; i <= 10; i++) {
    orderData = await sigill.getOrder(orderId);
    if (orderData.buyer !== "0x0000000000000000000000000000000000000000") break;
    console.log(`  RPC replica catching up... (${i}/10)`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (orderData.buyer === "0x0000000000000000000000000000000000000000") {
    throw new Error(
      "getOrder still empty after 20s — tx may have reverted silently",
    );
  }

  console.log("\n  On-chain state (everyone sees):");
  console.log(`    buyer       : ${orderData.buyer}`);
  console.log(`    observer    : ${orderData.observer}`);
  console.log(`    encProductId: ${orderData.encProductId} (opaque)`);
  console.log(
    `    encPaid     : ${orderData.encPaid} (opaque — amount hidden)`,
  );
  console.log(`    status      : Pending\n`);

  // ── 7. Observer decrypts product + payment ────────────
  console.log("⑦ Observer decrypting order details...");

  const pid = await tryUserDecrypt(
    FhevmType.euint64,
    sigillAddress,
    observer,
    BigInt(orderData.encProductId),
  );
  const paid = await tryUserDecrypt(
    FhevmType.euint64,
    sigillAddress,
    observer,
    BigInt(orderData.encPaid),
  );

  if (pid === null || paid === null) {
    throw new Error("Failed to decrypt product/paid — FHE network delay?");
  }
  console.log(`  Decrypted productId: ${pid}`);
  console.log(`  Decrypted payment  : ${Number(paid) / 1e6} USDC`);

  const product = PRODUCT_MAP[Number(pid)];
  if (!product) throw new Error(`Unknown product ID: ${pid}`);
  console.log(`  Product: ${product.label}`);

  const expectedPrice = BigInt(product.unitPrice) * 1_000_000n;
  if (paid < expectedPrice) {
    console.log(
      `  Payment short (${paid} < ${expectedPrice}) — rejecting order`,
    );
    const rejectTx = await (sigill.connect(observer) as any).rejectOrder(
      orderId,
      "payment below product price",
    );
    await rejectTx.wait();
    console.log(`  Rejected — buyer refunded. Tx: ${rejectTx.hash}`);
    console.log(txLink(rejectTx.hash));
    return;
  }

  // ── 8. Purchase + hybrid-encrypt the code ─────────────
  console.log("\n⑧ Purchasing from Reloadly (sandbox)...");
  const giftCardCode = await purchaseGiftCard(
    product.productId,
    product.unitPrice,
  );
  console.log(`  Gift card code obtained: ${giftCardCode}`);

  console.log("\n  Hybrid encryption:");
  const aesKey = generateAesKey();
  const payload = aesEncrypt(giftCardCode, aesKey);
  const ipfsCid = await uploadToIpfs(payload);
  console.log(`  IPFS CID: ${ipfsCid}`);

  const aesKeyBigInt = aesKeyToBigInt(aesKey);
  const encAesKey = await fhevm
    .createEncryptedInput(sigillAddress, observer.address)
    .add128(aesKeyBigInt)
    .encrypt();

  console.log("\n⑨ Fulfilling order (releases escrowed cUSDC to observer)...");
  const fulfillTx = await (sigill.connect(observer) as any).fulfillOrder(
    orderId,
    encAesKey.handles[0],
    encAesKey.inputProof,
    ipfsCid,
  );
  await fulfillTx.wait();
  console.log(`  Fulfilled! Tx: ${fulfillTx.hash}`);
  console.log(txLink(fulfillTx.hash));

  // ── 10. Buyer decrypts ─────────────────────────────────
  console.log("\n⑩ Buyer decrypting gift card code...");
  const finalOrder = await sigill.getOrder(orderId);

  const aesKeyValue = await tryUserDecrypt(
    FhevmType.euint128,
    sigillAddress,
    buyer,
    BigInt(finalOrder.encAesKey),
  );
  if (aesKeyValue === null) {
    console.log("\n  FHE network still processing — retry later.");
    console.log(`  IPFS CID: ${finalOrder.ipfsCid}`);
    console.log(`  (For demo: original code was "${giftCardCode}")`);
    return;
  }

  const fetchedPayload = await fetchFromIpfs(finalOrder.ipfsCid);
  const recoveredKey = bigIntToAesKey(aesKeyValue);
  const decryptedCode = aesDecrypt(fetchedPayload, recoveredKey);

  console.log("\n╔══════════════════════════════════════════╗");
  console.log(`║  Gift card code: ${decryptedCode.padEnd(23)}║`);
  console.log("╚══════════════════════════════════════════╝");

  // ── 11. Observer unwraps cUSDC payment → plaintext USDC ──
  console.log("\n⑪ Observer unwrapping cUSDC payment → USDC...");

  const observerUsdcBefore = await usdc.balanceOf(observer.address);
  console.log(`  Observer USDC before: ${Number(observerUsdcBefore) / 1e6}`);

  // Observer's cUSDC balance = paid - platformFee (0.25%).
  const platformFee = (paid * 25n) / 10000n;
  const observerCut = paid - platformFee;
  const encUnwrapAmount = await fhevm
    .createEncryptedInput(cUSDCAddress, observer.address)
    .add64(observerCut)
    .encrypt();

  const requestTx = await (cUSDC.connect(observer) as any).requestUnwrap(
    encUnwrapAmount.handles[0],
    encUnwrapAmount.inputProof,
  );
  const requestReceipt = await requestTx.wait();
  console.log(`  requestUnwrap tx: ${requestTx.hash}`);
  console.log(txLink(requestTx.hash));

  const unwrapLog = requestReceipt!.logs.find((log: any) => {
    try {
      return (
        cUSDC.interface.parseLog({
          topics: log.topics as string[],
          data: log.data,
        })?.name === "UnwrapRequested"
      );
    } catch {
      return false;
    }
  });
  const unwrapArgs = cUSDC.interface.parseLog({
    topics: unwrapLog!.topics as string[],
    data: unwrapLog!.data,
  })!.args;
  const unwrapId = unwrapArgs.unwrapId;
  const debitHandle = BigInt(unwrapArgs.encAmountHandle);
  console.log(`  Unwrap #${unwrapId} requested, decrypting debit handle...`);

  const debitPlain = await tryUserDecrypt(
    FhevmType.euint64,
    cUSDCAddress,
    observer,
    debitHandle,
  );
  if (debitPlain === null) {
    console.log(
      "\n  FHE network still processing — retry claimUnwrap later with the decrypted value.",
    );
    return;
  }
  console.log(`  Debit plaintext: ${Number(debitPlain) / 1e6} USDC`);

  const claimTx = await (cUSDC.connect(observer) as any).claimUnwrap(
    unwrapId,
    debitPlain,
  );
  await claimTx.wait();
  console.log(`  Claimed! Tx: ${claimTx.hash}`);
  console.log(txLink(claimTx.hash));

  const observerUsdcAfter = await usdc.balanceOf(observer.address);
  console.log(`  Observer USDC after : ${Number(observerUsdcAfter) / 1e6}`);
  console.log(
    `  Delta: +${Number(observerUsdcAfter - observerUsdcBefore) / 1e6} USDC`,
  );

  // ── 12. Observer reputation summary ──────────────────────
  console.log("\n⑫ Observer reputation:");
  const details = await sigill.getObserverDetail();
  const me = details.find(
    (d: any) =>
      d.observerAddress.toLowerCase() === observer.address.toLowerCase(),
  );
  if (me) {
    console.log(`  successRate (1e6 scaled): ${me.sucessRate}`);
    console.log(`  slotLeft / soltSize     : ${me.slotLeft} / ${me.soltSize}`);
    console.log(
      `  bond                    : ${ethers.formatEther(
        await sigill.getObserverBondAmount(observer.address),
      )} ETH`,
    );
    console.log(
      `  ordersCompleted         : ${await sigill.getOrderCompleted(
        observer.address,
      )}`,
    );
  }

  console.log("\n── Privacy summary ──");
  console.log("✓ productId   — FHE-encrypted, only observer could decrypt");
  console.log(
    "✓ payment     — cUSDC (encrypted balance); amount hidden on-chain",
  );
  console.log("✓ AES key     — FHE-encrypted, only buyer can decrypt");
  console.log("✓ gift card   — AES-encrypted on IPFS");
  console.log(
    "✓ ETH movement — only 0.01 bond visible; payment is cUSDC-encrypted",
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
