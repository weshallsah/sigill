

import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import type { MockConfidentialUSDC, MockUSDC, Sigill } from "../typechain-types";

const BOND = ethers.parseEther("0.01");
const ORDER_TIMEOUT = 10 * 60;
const QUOTE_TTL = 5 * 60;
const WRAP_AMOUNT = 100_000_000n; // 100 cUSDC

const PRODUCT_PRICE = 10_000_000n; // $10 cUSDC base units
const OBSERVER_FEE = 0n;
const PLATFORM_FEE_NUM = 25n; // 25 / 10000 = 0.25%
const PLATFORM_FEE_DENOM = 10000n;
const PLATFORM_FEE_AMOUNT =
  (PRODUCT_PRICE * PLATFORM_FEE_NUM) / PLATFORM_FEE_DENOM; // 25_000
const TOTAL_AMOUNT = PRODUCT_PRICE + OBSERVER_FEE + PLATFORM_FEE_AMOUNT; // 10_025_000
const PROTOCOL_VAULT = "0x37DFfFfB73b4A7eE6584F1ea56bac618c29c6882";

// ─── FHE mock helpers (Zama) ─────────────────────────────────────────────────

function toBytes32(handle: bigint | string): string {
  if (typeof handle === "string") {
    return ethers.zeroPadValue(handle, 32);
  }
  return "0x" + handle.toString(16).padStart(64, "0");
}

async function encryptUint64(
  contractAddress: string,
  signer: HardhatEthersSigner,
  value: bigint,
) {
  const enc = await fhevm
    .createEncryptedInput(contractAddress, signer.address)
    .add64(value)
    .encrypt();
  return { handle: enc.handles[0], inputProof: enc.inputProof };
}

async function encryptUint128(
  contractAddress: string,
  signer: HardhatEthersSigner,
  value: bigint,
) {
  const enc = await fhevm
    .createEncryptedInput(contractAddress, signer.address)
    .add128(value)
    .encrypt();
  return { handle: enc.handles[0], inputProof: enc.inputProof };
}

async function makeQuoteCall(
  sigill: Sigill,
  buyer: HardhatEthersSigner,
  productId: bigint,
  observerAddress: string,
  amountUsdc: bigint,
) {
  const sigillAddress = await sigill.getAddress();
  const enc = await fhevm
    .createEncryptedInput(sigillAddress, buyer.address)
    .add64(productId)
    .add64(amountUsdc)
    .encrypt();
  return sigill
    .connect(buyer)
    .quoteOrder(enc.handles[0], observerAddress, enc.handles[1], enc.inputProof);
}

async function unsealUint64(
  contractAddress: string,
  signer: HardhatEthersSigner,
  handle: bigint | string,
): Promise<bigint> {
  return fhevm.userDecryptEuint(
    FhevmType.euint64,
    toBytes32(handle),
    contractAddress,
    signer,
  );
}

async function expectPlaintext64(handle: bigint | string, value: bigint) {
  expect(await fhevm.debugger.decryptEuint(FhevmType.euint64, handle)).to.equal(
    value,
  );
}

function parseLogByName<T extends { interface: { parseLog: (l: { topics: string[]; data: string }) => { name: string; args: Record<string, unknown> } | null } }>(
  contract: T,
  receipt: { logs: ReadonlyArray<{ topics: ReadonlyArray<string>; data: string }> },
  name: string,
) {
  const log = receipt.logs.find((l) => {
    try {
      return (
        contract.interface.parseLog({
          topics: l.topics as string[],
          data: l.data,
        })?.name === name
      );
    } catch {
      return false;
    }
  });
  if (!log) throw new Error(`event ${name} not in receipt`);
  return contract.interface.parseLog({
    topics: log.topics as string[],
    data: log.data,
  })!;
}

async function quoteAndConfirm(
  sigill: Sigill,
  cUSDC: MockConfidentialUSDC,
  buyer: HardhatEthersSigner,
  observer: HardhatEthersSigner,
  productId: bigint,
  amountUsdc: bigint = PRODUCT_PRICE,
): Promise<bigint> {
  const quoteReceipt = await (
    await makeQuoteCall(sigill, buyer, productId, observer.address, amountUsdc)
  ).wait();
  const quoted = parseLogByName(sigill, quoteReceipt!, "OrderQuoted");
  const pendingId = quoted.args.pendingId as bigint;

  const confirmReceipt = await (
    await sigill.connect(buyer).confirmOrder(pendingId)
  ).wait();

  const log = confirmReceipt!.logs.find((l) => {
    try {
      const name = sigill.interface.parseLog({
        topics: l.topics as string[],
        data: l.data,
      })?.name;
      return name === "OrderInProccessed" || name === "OrderInQueued";
    } catch {
      return false;
    }
  });
  const parsed = sigill.interface.parseLog({
    topics: log!.topics as string[],
    data: log!.data,
  })!;
  return parsed.args.orderId as bigint;
}

describe("Sigill — quote-then-confirm E2E", () => {
  let usdc: MockUSDC;
  let cUSDC: MockConfidentialUSDC;
  let sigill: Sigill;
  let sigillAddr: string;
  let cUSDCAddr: string;

  let deployer: HardhatEthersSigner;
  let buyer: HardhatEthersSigner;
  let buyer2: HardhatEthersSigner;
  let observer: HardhatEthersSigner;
  let observer2: HardhatEthersSigner;
  let observer3: HardhatEthersSigner;
  let outsider: HardhatEthersSigner;

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn("Sigill tests require the FHEVM mock; skipping on a live network.");
      this.skip();
    }

    [deployer, buyer, buyer2, observer, observer2, observer3, outsider] =
      await ethers.getSigners();

    const Mock = await ethers.getContractFactory("MockUSDC");
    usdc = (await Mock.connect(deployer).deploy()) as unknown as MockUSDC;
    await usdc.waitForDeployment();

    const C = await ethers.getContractFactory("MockConfidentialUSDC");
    cUSDC = (await C.connect(deployer).deploy(
      await usdc.getAddress(),
      "Confidential USDC",
      "cUSDC",
      "",
    )) as unknown as MockConfidentialUSDC;
    await cUSDC.waitForDeployment();
    cUSDCAddr = await cUSDC.getAddress();

    const S = await ethers.getContractFactory("Sigill");
    sigill = (await S.connect(deployer).deploy(
      await cUSDC.getAddress(),
    )) as unknown as Sigill;
    await sigill.waitForDeployment();
    sigillAddr = await sigill.getAddress();

    // Activate product IDs 1..10 in the catalog.
    for (let i = 1; i <= 10; i++) {
      await (
        await sigill
          .connect(deployer)
          .setProductActive(i, true)
      ).wait();
    }

    const OPERATOR_UNTIL = (1n << 48n) - 1n; // max uint48
    for (const b of [buyer, buyer2]) {
      await (await usdc.connect(b).mint(b.address, 1_000_000_000n)).wait();
      await (
        await usdc.connect(b).approve(await cUSDC.getAddress(), WRAP_AMOUNT)
      ).wait();
      await (await cUSDC.connect(b).wrap(b.address, WRAP_AMOUNT)).wait();
      await (await cUSDC.connect(b).setOperator(sigillAddr, OPERATOR_UNTIL)).wait();
    }
  });

  // ─── Deployment / constants ─────────────────────────────────────────────

  describe("deployment", () => {
    it("wires cUSDC into Sigill", async () => {
      expect(await sigill.cUSDC()).to.equal(await cUSDC.getAddress());
    });

    it("sets admin = deployer", async () => {
      expect(await sigill.admin()).to.equal(deployer.address);
    });

    it("exposes the public constants", async () => {
      expect(await sigill.ORDER_TIMEOUT()).to.equal(ORDER_TIMEOUT);
      expect(await sigill.QUOTE_TTL()).to.equal(QUOTE_TTL);
      expect(await sigill.PRICISION()).to.equal(1_000_000);
      expect(await sigill.MIN_BOND()).to.equal(BOND);
      expect(await sigill.getBondAmount()).to.equal(BOND);
    });

    it("starts with zero observers and zero orders", async () => {
      expect(await sigill.getObserversCount()).to.equal(0);
      expect(await sigill.nextOrderId()).to.equal(0);
      expect(await sigill.nextPendingId()).to.equal(0);
      expect(await sigill.getObservers()).to.deep.equal([]);
    });
  });

  // ─── Product catalog ────────────────────────────────────────────────────

  describe("product catalog", () => {
    it("activates products via setProductActive", async () => {
      expect(await sigill.productActive(1)).to.equal(true);
    });

    it("deactivates a product via setProductActive(false)", async () => {
      await (
        await sigill.connect(deployer).setProductActive(1, false)
      ).wait();
      expect(await sigill.productActive(1)).to.equal(false);
    });

    it("rejects setProductActive from non-admin", async () => {
      await expect(
        sigill.connect(outsider).setProductActive(99, true),
      ).to.be.revertedWith("Not admin");
    });

    it("returns false for unset products", async () => {
      expect(await sigill.productActive(999)).to.equal(false);
    });
  });

  // ─── registerObserver ───────────────────────────────────────────────────

  describe("registerObserver", () => {
    it("registers when bond is sufficient and emits event", async () => {
      await expect(
        sigill.connect(observer).registerObserver(OBSERVER_FEE, { value: BOND }),
      )
        .to.emit(sigill, "ObserverRegistered")
        .withArgs(observer.address, BOND);

      expect(await sigill.getObserverBondAmount(observer.address)).to.equal(
        BOND,
      );
      expect(await sigill.getObserversCount()).to.equal(1);
      expect(await sigill.getObserverAt(0)).to.equal(observer.address);
      expect(await sigill.getObservers()).to.deep.equal([observer.address]);
    });

    it("reverts when bond is below the minimum", async () => {
      await expect(
        sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND - 1n }),
      ).to.be.revertedWith("Bond too low");
    });

    it("stores the observer's flat fee as a plaintext uint64 in the catalog", async () => {
      const fee = 500_000n;
      await (
        await sigill
          .connect(observer)
          .registerObserver(fee, { value: BOND })
      ).wait();

      const [details] = await sigill.getObserverDetail();
      expect(details.observerAddress).to.equal(observer.address);

      expect(details.observerFees).to.equal(fee);
    });

    it("getObserverAt reverts on out-of-bounds index", async () => {
      await expect(sigill.getObserverAt(0)).to.be.revertedWith(
        "Index out of bounds",
      );
    });
  });

  // ─── quoteOrder ─────────────────────────────────────────────────────────

  describe("quoteOrder", () => {
    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
    });

    it("emits OrderQuoted with the expected total handle the buyer can unseal", async () => {
      const tx = await makeQuoteCall(sigill, buyer, 1n, observer.address, PRODUCT_PRICE);
      const receipt = await tx.wait();
      const ev = parseLogByName(sigill, receipt!, "OrderQuoted");

      expect(ev.args.pendingId).to.equal(0n);
      expect(ev.args.buyer).to.equal(buyer.address);
      expect(ev.args.observer).to.equal(observer.address);

      await expectPlaintext64(BigInt(ev.args.productIdHandle as bigint), 1n);

      const handle = ev.args.expectedTotalHandle as bigint;
      expect(await unsealUint64(sigillAddr, buyer, handle)).to.equal(TOTAL_AMOUNT);

      const block = await ethers.provider.getBlock(receipt!.blockNumber);
      expect(ev.args.expiresAt).to.equal(BigInt(block!.timestamp) + BigInt(QUOTE_TTL));

      expect(await sigill.nextPendingId()).to.equal(1n);
    });

    it("stashes a PendingOrder addressable via getPendingOrder", async () => {
      await (
        await makeQuoteCall(sigill, buyer, 1n, observer.address, PRODUCT_PRICE)
      ).wait();

      const p = await sigill.getPendingOrder(0n);
      expect(p.buyer).to.equal(buyer.address);
      expect(p.observer).to.equal(observer.address);

      await expectPlaintext64(BigInt(p.encProductId), 1n);
      expect(await unsealUint64(sigillAddr, buyer, BigInt(p.expectedTotal))).to.equal(
        TOTAL_AMOUNT,
      );
    });

    it("computes total = price + observerFee + 0.25% platform fee", async () => {
      const customFee = 750_000n;
      await (
        await sigill
          .connect(observer2)
          .registerObserver(customFee, { value: BOND })
      ).wait();

      const tx = await makeQuoteCall(sigill, buyer, 1n, observer2.address, PRODUCT_PRICE);
      const receipt = await tx.wait();
      const ev = parseLogByName(sigill, receipt!, "OrderQuoted");
      const handle = ev.args.expectedTotalHandle as bigint;

      const expected =
        PRODUCT_PRICE + customFee + (PRODUCT_PRICE * 25n) / 10000n;
      expect(await unsealUint64(sigillAddr, buyer, handle)).to.equal(expected);
    });

    it("reverts when the chosen observer is not bonded", async () => {
      await expect(
        makeQuoteCall(sigill, buyer, 1n, outsider.address, PRODUCT_PRICE),
      ).to.be.revertedWith("Observer not bonded");
    });

    it("reverts when the observer queue is full", async () => {
      // Fill all 4 slots with confirmed orders.
      for (let i = 0; i < 4; i++) {
        await quoteAndConfirm(sigill, cUSDC, buyer, observer, BigInt(i + 1));
      }
      await expect(
        makeQuoteCall(sigill, buyer, 5n, observer.address, PRODUCT_PRICE),
      ).to.be.revertedWith("Observers queue is full");
    });
  });

  // ─── confirmOrder ───────────────────────────────────────────────────────

  describe("confirmOrder — happy path", () => {
    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
    });

    it("escrows TOTAL_AMOUNT, sets order Pending, emits OrderInProccessed", async () => {
      const orderId = await quoteAndConfirm(
        sigill,
        cUSDC,
        buyer,
        observer,
        7n,
      );
      expect(orderId).to.equal(0n);
      expect(await sigill.nextOrderId()).to.equal(1n);

      const o = await sigill.getOrder(0n);
      expect(o.buyer).to.equal(buyer.address);
      expect(o.observer).to.equal(observer.address);
      expect(o.status).to.equal(0); // Pending

      await expectPlaintext64(BigInt(o.encProductId), 7n);
      expect(await unsealUint64(sigillAddr, buyer, BigInt(o.encPaid))).to.equal(
        TOTAL_AMOUNT,
      );
      await expectPlaintext64(
        BigInt(o.platformFee),
        PLATFORM_FEE_AMOUNT,
      );

      // Sigill holds the full escrow.
      const sigillEnc = await cUSDC.confidentialBalanceOf(await sigill.getAddress());
      await expectPlaintext64(sigillEnc, TOTAL_AMOUNT);

      // Buyer was debited the total.
      expect(
        await unsealUint64(cUSDCAddr, buyer, await cUSDC.confidentialBalanceOf(buyer.address)),
      ).to.equal(WRAP_AMOUNT - TOTAL_AMOUNT);
    });

    it("deletes the pending entry after confirm", async () => {
      await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
      // After delete, the stash is zeroed.
      const p = await sigill.getPendingOrder(0n);
      expect(p.buyer).to.equal(ethers.ZeroAddress);

      expect(p.encProductId).to.equal(ethers.ZeroHash);
    });
  });

  // ─── operator model ──────────────────────────────────────────────────────

  describe("confirmOrder — operator model", () => {
    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
    });

    it("reverts with 'Sigill not operator' if the buyer revoked operator status", async () => {
      const quoteReceipt = await (
        await makeQuoteCall(sigill, buyer, 1n, observer.address, PRODUCT_PRICE)
      ).wait();
      const quoted = parseLogByName(sigill, quoteReceipt!, "OrderQuoted");
      const pendingId = quoted.args.pendingId as bigint;

      await (await cUSDC.connect(buyer).setOperator(sigillAddr, 0)).wait();
      await expect(
        sigill.connect(buyer).confirmOrder(pendingId),
      ).to.be.revertedWith("Sigill not operator");

      // Re-grant and it goes through.
      await (
        await cUSDC.connect(buyer).setOperator(sigillAddr, (1n << 48n) - 1n)
      ).wait();
      await (await sigill.connect(buyer).confirmOrder(pendingId)).wait();
    });

    it("zeroes the escrow when the sealed balance can't cover the quote (silent clamp)", async () => {
      const bigPrice = WRAP_AMOUNT * 2n;
      const quoteReceipt = await (
        await makeQuoteCall(sigill, buyer, 1n, observer.address, bigPrice)
      ).wait();
      const quoted = parseLogByName(sigill, quoteReceipt!, "OrderQuoted");
      const pendingId = quoted.args.pendingId as bigint;

      const receipt = await (
        await sigill.connect(buyer).confirmOrder(pendingId)
      ).wait();
      const parsed = parseLogByName(sigill, receipt!, "OrderInProccessed");
      const o = await sigill.getOrder(parsed.args.orderId as bigint);

      expect(o.status).to.equal(0); // Pending
      await expectPlaintext64(BigInt(o.encPaid), 0n);
      await expectPlaintext64(BigInt(o.platformFee), 0n);
      expect(
        await unsealUint64(cUSDCAddr, buyer, await cUSDC.confidentialBalanceOf(buyer.address)),
      ).to.equal(WRAP_AMOUNT);
      await expectPlaintext64(
        await cUSDC.confidentialBalanceOf(sigillAddr),
        0n,
      );
    });
  });

  // ─── confirmOrder — tamper / preconditions ─────────────────────────────

  describe("confirmOrder — tamper detection", () => {
    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
    });

    async function quote(b = buyer, productId = 1n, obs = observer, amountUsdc = PRODUCT_PRICE) {
      const r = await (
        await makeQuoteCall(sigill, b, productId, obs.address, amountUsdc)
      ).wait();
      const ev = parseLogByName(sigill, r!, "OrderQuoted");
      return ev.args.pendingId as bigint;
    }

    it("still decrements the observer slot when the pull clamped to zero", async () => {
      const r = await (
        await makeQuoteCall(sigill, buyer, 1n, observer.address, WRAP_AMOUNT * 2n)
      ).wait();
      const ev = parseLogByName(sigill, r!, "OrderQuoted");
      const pendingId = ev.args.pendingId as bigint;
      await (await sigill.connect(buyer).confirmOrder(pendingId)).wait();

      const [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(3);
    });

    it("reverts on an unknown pendingId", async () => {
      await expect(
        sigill.connect(buyer).confirmOrder(999n),
      ).to.be.revertedWith("Unknown quote");
    });

    it("reverts if a non-buyer tries to confirm someone else's quote", async () => {
      const pendingId = await quote(buyer);

      await expect(
        sigill.connect(buyer2).confirmOrder(pendingId),
      ).to.be.revertedWith("Not buyer");
    });

    it("reverts after the quote TTL has passed", async () => {
      const pendingId = await quote();
      await time.increase(QUOTE_TTL + 1);
      await expect(
        sigill.connect(buyer).confirmOrder(pendingId),
      ).to.be.revertedWith("Quote expired");
    });
  });

  // ─── fulfillOrder ───────────────────────────────────────────────────────

  describe("fulfillOrder", () => {
    const aesKey = 0x1234_5678_9abc_def0_1234_5678_9abc_def0n;
    let orderId: bigint;

    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
      orderId = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
    });

    it("splits escrow between observer and PROTOCOL_VAULT, marks Fulfilled", async () => {
      const encAesKey = await encryptUint128(sigillAddr, observer, aesKey);

      await expect(
        sigill
          .connect(observer)
          .fulfillOrder(orderId, encAesKey.handle, encAesKey.inputProof, "ipfs://cid"),
      )
        .to.emit(sigill, "OrderFulfilled")
        .withArgs(orderId, "ipfs://cid");

      const o = await sigill.getOrder(orderId);
      expect(o.status).to.equal(2); // Fulfilled
      expect(o.ipfsCid).to.equal("ipfs://cid");

      // Observer received (TOTAL_AMOUNT - platformFee) = price + observerFee.
      expect(
        await unsealUint64(cUSDCAddr, observer, await cUSDC.confidentialBalanceOf(observer.address)),
      ).to.equal(PRODUCT_PRICE + OBSERVER_FEE);

      // Protocol vault received the platform fee.
      const vaultBal = await cUSDC.confidentialBalanceOf(PROTOCOL_VAULT);
      await expectPlaintext64(vaultBal, PLATFORM_FEE_AMOUNT);

      const sigillBal = await cUSDC.confidentialBalanceOf(await sigill.getAddress());
      await expectPlaintext64(sigillBal, 0n);

      expect(await sigill.getOrderCompleted(observer.address)).to.equal(1);
    });

    it("reverts if a non-observer tries to fulfill", async () => {
      const encAesKey = await encryptUint128(sigillAddr, outsider, aesKey);
      await expect(
        sigill
          .connect(outsider)
          .fulfillOrder(orderId, encAesKey.handle, encAesKey.inputProof, "cid"),
      ).to.be.revertedWith("Not observer");
    });

    it("reverts on the second fulfillment of the same order", async () => {
      const encAesKey1 = await encryptUint128(sigillAddr, observer, aesKey);
      await (
        await sigill
          .connect(observer)
          .fulfillOrder(orderId, encAesKey1.handle, encAesKey1.inputProof, "cid-1")
      ).wait();

      const encAesKey2 = await encryptUint128(sigillAddr, observer, aesKey);
      await expect(
        sigill
          .connect(observer)
          .fulfillOrder(orderId, encAesKey2.handle, encAesKey2.inputProof, "cid-2"),
      ).to.be.revertedWith("Not pending");
    });

    it("reverts when fulfilling after the deadline", async () => {
      await time.increase(ORDER_TIMEOUT + 1);
      const encAesKey = await encryptUint128(sigillAddr, observer, aesKey);
      await expect(
        sigill
          .connect(observer)
          .fulfillOrder(orderId, encAesKey.handle, encAesKey.inputProof, "cid"),
      ).to.be.revertedWith("Deadline passed");
    });
  });

  // ─── rejectOrder ────────────────────────────────────────────────────────

  describe("rejectOrder", () => {
    let orderId: bigint;

    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
      orderId = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
    });

    it("refunds the full TOTAL_AMOUNT to the buyer and emits OrderRejected", async () => {
      expect(
        await unsealUint64(cUSDCAddr, buyer, await cUSDC.confidentialBalanceOf(buyer.address)),
      ).to.equal(WRAP_AMOUNT - TOTAL_AMOUNT);

      await expect(
        sigill.connect(observer).rejectOrder(orderId, "price too low"),
      )
        .to.emit(sigill, "OrderRejected")
        .withArgs(orderId, "price too low");

      const o = await sigill.getOrder(orderId);
      expect(o.status).to.equal(4); // Rejected

      expect(
        await unsealUint64(cUSDCAddr, buyer, await cUSDC.confidentialBalanceOf(buyer.address)),
      ).to.equal(WRAP_AMOUNT);
    });

    it("reverts if a non-observer tries to reject", async () => {
      await expect(
        sigill.connect(outsider).rejectOrder(orderId, "reason"),
      ).to.be.revertedWith("Not observer");
    });

    it("reverts on rejecting an already-fulfilled order", async () => {
      const encAesKey = await encryptUint128(sigillAddr, observer, 1n);
      await (
        await sigill
          .connect(observer)
          .fulfillOrder(orderId, encAesKey.handle, encAesKey.inputProof, "cid")
      ).wait();

      await expect(
        sigill.connect(observer).rejectOrder(orderId, "reason"),
      ).to.be.revertedWith("Not pending");
    });
  });

  // ─── refund (buyer reclaims after deadline) ─────────────────────────────

  describe("refund", () => {
    let orderId: bigint;

    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
      orderId = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
    });

    it("reverts before the deadline", async () => {
      await expect(sigill.connect(buyer).refund(orderId)).to.be.revertedWith(
        "Deadline not passed",
      );
    });

    it("reverts if a non-buyer calls", async () => {
      await time.increase(ORDER_TIMEOUT + 1);
      await expect(
        sigill.connect(outsider).refund(orderId),
      ).to.be.revertedWith("Not buyer");
    });

    it("refunds the buyer, slashes observer bond 50%, emits OrderRefunded", async () => {
      await time.increase(ORDER_TIMEOUT + 1);

      expect(await sigill.getObserverBondAmount(observer.address)).to.equal(
        BOND,
      );

      await expect(sigill.connect(buyer).refund(orderId))
        .to.emit(sigill, "OrderRefunded")
        .withArgs(orderId);

      const o = await sigill.getOrder(orderId);
      expect(o.status).to.equal(3); // Refunded

      expect(await sigill.getObserverBondAmount(observer.address)).to.equal(
        BOND / 2n,
      );

      expect(
        await unsealUint64(cUSDCAddr, buyer, await cUSDC.confidentialBalanceOf(buyer.address)),
      ).to.equal(WRAP_AMOUNT);
    });

    it("reverts on refunding an already-fulfilled order", async () => {
      const encAesKey = await encryptUint128(sigillAddr, observer, 1n);
      await (
        await sigill
          .connect(observer)
          .fulfillOrder(orderId, encAesKey.handle, encAesKey.inputProof, "cid")
      ).wait();
      await time.increase(ORDER_TIMEOUT + 1);
      await expect(sigill.connect(buyer).refund(orderId)).to.be.revertedWith(
        "Not pending",
      );
    });
  });

  // ─── Observer queue / multi-order ───────────────────────────────────────

  describe("observer queue", () => {
    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
    });

    it("tracks queue length and per-index order IDs across multiple orders", async () => {
      // Buyer needs enough cUSDC for 3 orders.
      await (
        await usdc.connect(buyer).mint(buyer.address, 1_000_000_000n)
      ).wait();
      await (
        await usdc
          .connect(buyer)
          .approve(await cUSDC.getAddress(), WRAP_AMOUNT)
      ).wait();
      await (await cUSDC.connect(buyer).wrap(buyer.address, WRAP_AMOUNT)).wait();

      for (let i = 0; i < 3; i++) {
        await quoteAndConfirm(sigill, cUSDC, buyer, observer, BigInt(i + 1));
      }

      expect(await sigill.getQueueLength(observer.address)).to.equal(3);
      expect(await sigill.getOrderQueue(observer.address)).to.deep.equal([
        0n,
        1n,
        2n,
      ]);
      expect(await sigill.getQueueAt(observer.address, 1)).to.equal(1);
      expect(await sigill.observersQueue(observer.address)).to.equal(3);
    });

    it("getQueueAt reverts on out-of-bounds index", async () => {
      await expect(
        sigill.getQueueAt(observer.address, 0),
      ).to.be.revertedWith("Index out of bounds");
    });
  });

  // ─── Observer slot system ───────────────────────────────────────────────

  describe("observer slot system", () => {
    beforeEach(async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();

      await (
        await usdc.connect(buyer).mint(buyer.address, 1_000_000_000n)
      ).wait();
      await (
        await usdc
          .connect(buyer)
          .approve(await cUSDC.getAddress(), 100_000_000n)
      ).wait();
      await (await cUSDC.connect(buyer).wrap(buyer.address, 100_000_000n)).wait();
    });

    it("starts with slotLeft = soltSize = 4 after registration", async () => {
      const [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(4);
      expect(d.soltSize).to.equal(4);
      expect(d.sucessRate).to.equal(0);
    });

    it("decrements slotLeft on each confirmOrder", async () => {
      for (let i = 0; i < 3; i++) {
        await quoteAndConfirm(sigill, cUSDC, buyer, observer, BigInt(i + 1));
      }
      const [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(1);
      expect(d.soltSize).to.equal(4);
    });

    it("frees a slot on fulfillOrder and bumps sucessRate", async () => {
      const oid = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
      let [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(3);

      const k = await encryptUint128(sigillAddr, observer, 7n);
      await (
        await sigill.connect(observer).fulfillOrder(oid, k.handle, k.inputProof, "cid")
      ).wait();
      [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(4);
      expect(d.sucessRate).to.be.greaterThan(0);
    });

    it("frees a slot on rejectOrder", async () => {
      const oid = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
      let [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(3);

      await (
        await sigill.connect(observer).rejectOrder(oid, "price too low")
      ).wait();
      [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(4);
      expect(d.sucessRate).to.equal(0);
    });

    it("does NOT free a slot on buyer refund (slot stays consumed)", async () => {
      const oid = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
      let [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(3);

      await time.increase(ORDER_TIMEOUT + 1);
      await (await sigill.connect(buyer).refund(oid)).wait();
      [d] = await sigill.getObserverDetail();
      expect(d.slotLeft).to.equal(3);
    });
  });

  // ─── Multiple observers ─────────────────────────────────────────────────

  describe("multiple observers", () => {
    it("forbids cross-observer fulfillment and rejection", async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
      await (
        await sigill
          .connect(observer2)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();

      const orderForObserver1 = await quoteAndConfirm(
        sigill,
        cUSDC,
        buyer,
        observer,
        1n,
      );

      const encAesKey = await encryptUint128(sigillAddr, observer2, 42n);
      await expect(
        sigill
          .connect(observer2)
          .fulfillOrder(orderForObserver1, encAesKey.handle, encAesKey.inputProof, "x"),
      ).to.be.revertedWith("Not observer");

      await expect(
        sigill.connect(observer2).rejectOrder(orderForObserver1, "mine"),
      ).to.be.revertedWith("Not observer");
    });

    it("slashes only the targeted observer when refund fires", async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
      await (
        await sigill
          .connect(observer2)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();

      const oid = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);
      await quoteAndConfirm(sigill, cUSDC, buyer2, observer2, 2n);

      await time.increase(ORDER_TIMEOUT + 1);
      await (await sigill.connect(buyer).refund(oid)).wait();

      expect(await sigill.getObserverBondAmount(observer.address)).to.equal(
        BOND / 2n,
      );
      expect(await sigill.getObserverBondAmount(observer2.address)).to.equal(
        BOND,
      );
    });
  });

  // ─── pickNextOrder ──────────────────────────────────────────────────────

  describe("pickNextOrder", () => {
    it("reverts when called by a non-observer", async () => {
      await expect(
        sigill.connect(outsider).pickNextOrder(),
      ).to.be.revertedWith("Only Observer allowed to call this");
    });

    it("surfaces the head Pending order for the calling observer", async () => {
      await (
        await sigill
          .connect(observer)
          .registerObserver(OBSERVER_FEE, { value: BOND })
      ).wait();
      const oid = await quoteAndConfirm(sigill, cUSDC, buyer, observer, 1n);

      const next = await sigill.connect(observer).pickNextOrder.staticCall();
      expect(next.buyer).to.equal(buyer.address);
      expect(next.observer).to.equal(observer.address);
      expect(await unsealUint64(sigillAddr, observer, BigInt(next.encPaid))).to.equal(
        TOTAL_AMOUNT,
      );
      // Calling pickNextOrder (non-static) flips status to Processing.
      await (await sigill.connect(observer).pickNextOrder()).wait();
      const o = await sigill.getOrder(oid);
      expect(o.status).to.equal(1); // Processing
    });
  });

  // ─── ERC-7984 wrapper: two-step oracle unwrap ────────────────────────────

  describe("ERC-7984 wrapper unwrap", () => {
    it("round-trips wrap → unwrap → publicDecrypt → finalizeUnwrap", async () => {
      expect(
        await unsealUint64(cUSDCAddr, buyer, await cUSDC.confidentialBalanceOf(buyer.address)),
      ).to.equal(WRAP_AMOUNT);

      const encUnwrap = await encryptUint64(cUSDCAddr, buyer, 40_000_000n);
      const reqReceipt = await (
        await cUSDC
          .connect(buyer)
          ["unwrap(address,address,bytes32,bytes)"](
            buyer.address,
            buyer.address,
            encUnwrap.handle,
            encUnwrap.inputProof,
          )
      ).wait();
      const ev = parseLogByName(cUSDC, reqReceipt!, "UnwrapRequested");
      const unwrapRequestId = ev.args.unwrapRequestId as string;
      expect(await cUSDC.unwrapRequester(unwrapRequestId)).to.equal(buyer.address);

      // Sealed balance was debited immediately.
      expect(
        await unsealUint64(cUSDCAddr, buyer, await cUSDC.confidentialBalanceOf(buyer.address)),
      ).to.equal(WRAP_AMOUNT - 40_000_000n);

      const cleartext = await fhevm.publicDecryptEuint(
        FhevmType.euint64,
        unwrapRequestId,
      );
      expect(cleartext).to.equal(40_000_000n);
      const { decryptionProof } = await fhevm.publicDecrypt([unwrapRequestId]);

      const usdcBefore = await usdc.balanceOf(buyer.address);
      await (
        await cUSDC
          .connect(buyer)
          .finalizeUnwrap(unwrapRequestId, cleartext, decryptionProof)
      ).wait();
      expect((await usdc.balanceOf(buyer.address)) - usdcBefore).to.equal(
        40_000_000n,
      );
      expect(await cUSDC.unwrapRequester(unwrapRequestId)).to.equal(
        ethers.ZeroAddress,
      );
    });

    it("rejects finalize of an unknown request id", async () => {
      const bogus = "0x" + "11".repeat(32);
      await expect(
        cUSDC.connect(outsider).finalizeUnwrap(bogus, 1n, "0x"),
      ).to.be.revertedWithCustomError(cUSDC, "InvalidUnwrapRequest");
    });
  });
});
