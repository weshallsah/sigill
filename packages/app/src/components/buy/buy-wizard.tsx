"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useAccount, useReadContract, usePublicClient, useWalletClient } from "wagmi";
import { decodeEventLog } from "viem";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import { ArrowLeft, ArrowRight } from "lucide-react";

import {
  addresses,
  cUSDCAbi,
  sigillAbi,
  type Product,
} from "@/lib/contracts";

import { useObservers } from "@/hooks/use-observers";
import { ensureZamaConnected } from "@/lib/zama";
import { simulateAndGetGas, GAS_CEILING } from "@/lib/gas";
import { EASE_OUT, stepVariants } from "@/lib/motion";
import { ProductStep } from "./step-product";
import { ObserverStep } from "./step-observer";
import { ConfirmStep } from "./step-confirm";

type Step = 0 | 1 | 2;

const STEPS = [
  { title: "Pick card", desc: "Three Amazon denominations, sealed with FHE." },
  { title: "Pick relay", desc: "Which observer fulfils the order." },
  { title: "Confirm", desc: "Two tx — quote, then confirm. Sigill pulls the sealed total itself." },
] as const;

const OPERATOR_WINDOW_SECONDS = 180n * 24n * 60n * 60n; // 180 days

export function BuyWizard() {
  const router = useRouter();
  const { address, isConnected } = useAccount();
  const publicClient = usePublicClient();
  const { data: walletClient } = useWalletClient();

  const [step, setStep] = useState<Step>(0);
  const [dir, setDir] = useState(1);
  const [product, setProduct] = useState<Product | null>(null);
  const [observerId, setObserverId] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);

  const { observers } = useObservers();
  const selectedObserver = observers.find((o) => o.id === observerId) ?? null;
  const priceRaw = useMemo(
    () => (product ? BigInt(product.priceUsdc) * 1_000_000n : 0n),
    [product],
  );

  const { data: cUSDCBalanceHandle } = useReadContract({
    address: addresses.cUSDC,
    abi: cUSDCAbi,
    functionName: "confidentialBalanceOf",
    args: address ? [address] : undefined,
    query: { enabled: !!address },
  });

  const balanceHandleBig = cUSDCBalanceHandle ? BigInt(cUSDCBalanceHandle) : 0n;
  const hasSealedBalance = balanceHandleBig > 0n;

  function go(delta: number) {
    setDir(delta);
    setStep((s) => Math.max(0, Math.min(2, s + delta)) as Step);
  }

  async function handlePlace() {
    if (!product || !selectedObserver || !publicClient || !walletClient) return;
    if (product.comingSoon) {
      toast.error(`${product.label} is coming soon — not orderable yet`);
      return;
    }
    if (selectedObserver.status !== "online") {
      toast.error("Relay queue just filled up — pick another");
      return;
    }
    try {
      setPlacing(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const client = await ensureZamaConnected(publicClient as any, walletClient);

      // ── 0. Operator grant (one-time) ─────────────────────

      const isOp = await publicClient.readContract({
        address: addresses.cUSDC,
        abi: cUSDCAbi,
        functionName: "isOperator",
        args: [walletClient.account!.address, addresses.sigill],
      });
      if (!isOp) {
        toast.message("Authorizing Sigill (one-time)");
        const until = BigInt(Math.floor(Date.now() / 1000)) + OPERATOR_WINDOW_SECONDS;
        const opCall = {
          address: addresses.cUSDC,
          abi: cUSDCAbi,
          functionName: "setOperator" as const,
          args: [addresses.sigill, Number(until)] as const,
          account: walletClient.account!,
        };
        const opGas = await simulateAndGetGas(
          publicClient,
          opCall,
          GAS_CEILING.cusdcSetOperator,
        );
        const opHash = await walletClient.writeContract({
          ...opCall,
          chain: walletClient.chain,
          gas: opGas,
        });
        const opReceipt = await publicClient.waitForTransactionReceipt({ hash: opHash });
        if (opReceipt.status !== "success") {
          throw new Error("Operator authorization reverted — try again");
        }
      }

      // ── 1. Quote ─────────────────────────────────────────
      toast.message("Encrypting order");
      const quoteInput = await client.encryptAmounts(addresses.sigill, [
        BigInt(product.id),
        priceRaw,
      ]);
      const [encProductId, encQuoteAmount] = quoteInput.handles;

      toast.message("Requesting quote");
      const quoteCall = {
        address: addresses.sigill,
        abi: sigillAbi,
        functionName: "quoteOrder" as const,
        args: [
          encProductId,
          selectedObserver.address,
          encQuoteAmount,
          quoteInput.inputProof,
        ] as const,
        account: walletClient.account!,
      };
      const quoteGas = await simulateAndGetGas(
        publicClient,
        quoteCall,
        GAS_CEILING.sigillQuoteOrder,
      );
      const quoteHash = await walletClient.writeContract({
        ...quoteCall,
        chain: walletClient.chain,
        gas: quoteGas,
      });
      const quoteReceipt = await publicClient.waitForTransactionReceipt({
        hash: quoteHash,
      });
      if (quoteReceipt.status !== "success") {
        throw new Error("quoteOrder reverted — relay may be at capacity or unbonded");
      }

      const quotedLog = quoteReceipt.logs
        .map((l: (typeof quoteReceipt.logs)[number]) => {
          try {
            const decoded = decodeEventLog({ abi: sigillAbi, data: l.data, topics: l.topics });
            return decoded.eventName === "OrderQuoted" ? decoded : null;
          } catch {
            return null;
          }
        })
        .find(Boolean);

      if (!quotedLog || !("pendingId" in quotedLog.args)) {
        throw new Error("Quote tx mined but no OrderQuoted event found");
      }
      const pendingId = quotedLog.args.pendingId as bigint;
      const expectedTotalHandle = quotedLog.args.expectedTotalHandle as bigint;

      // ── 2. Pre-flight balance check (best-effort, silent) ─
      if (balanceHandleBig !== 0n) {
        toast.message("Checking sealed balance");
        let sealedBal: bigint | null = null;
        let quotedTotal: bigint | null = null;
        for (let i = 0; i < 4 && (sealedBal === null || quotedTotal === null); i++) {
          try {
            sealedBal ??= await client.decryptHandle(balanceHandleBig, addresses.cUSDC);
          } catch { /* relayer lag — retry */ }
          try {
            quotedTotal ??= await client.decryptHandle(expectedTotalHandle, addresses.sigill);
          } catch { /* relayer lag — retry */ }
          if (sealedBal === null || quotedTotal === null) {
            await new Promise((r) => setTimeout(r, 2500));
          }
        }
        if (sealedBal !== null && quotedTotal !== null && sealedBal < quotedTotal) {
          const fmt = (v: bigint) => {
            const whole = v / 1_000_000n;
            const frac = (v % 1_000_000n).toString().padStart(6, "0").slice(0, 2).replace(/0+$/, "");
            return frac ? `${whole}.${frac}` : `${whole}`;
          };
          const need = quotedTotal - sealedBal;
          throw new Error(
            `Sealed balance is ${fmt(sealedBal)} cUSDC, need ${fmt(quotedTotal)} — wrap ${fmt(need)} more USDC first`,
          );
        }
      }

      // ── 3. Confirm ───────────────────────────────────────

      toast.message("Confirming order");
      const confirmCall = {
        address: addresses.sigill,
        abi: sigillAbi,
        functionName: "confirmOrder" as const,
        args: [pendingId] as const,
        account: walletClient.account!,
      };
      const confirmGas = await simulateAndGetGas(
        publicClient,
        confirmCall,
        GAS_CEILING.sigillConfirmOrder,
      );
      const confirmHash = await walletClient.writeContract({
        ...confirmCall,
        chain: walletClient.chain,
        gas: confirmGas,
      });
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: confirmHash,
      });
      if (receipt.status !== "success") {
        throw new Error("confirmOrder reverted — sealed balance may be insufficient");
      }

      const log = receipt.logs
        .map((l: (typeof receipt.logs)[number]) => {
          try {
            const decoded = decodeEventLog({ abi: sigillAbi, data: l.data, topics: l.topics });
            return decoded.eventName === "OrderInProccessed" ||
              decoded.eventName === "OrderInQueued"
              ? decoded
              : null;
          } catch {
            return null;
          }
        })
        .find(Boolean);

      const orderId = log?.args && "orderId" in log.args ? (log.args.orderId as bigint) : undefined;
      if (orderId === undefined) throw new Error("Order confirmed but no OrderInProccessed/OrderInQueued event found");

      const queued = log?.eventName === "OrderInQueued";
      toast.success(queued ? `Order #${String(orderId)} queued` : `Order #${String(orderId)} sealed`);
      router.push(`/order/${orderId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const friendly = /Observers queue is full/i.test(msg)
        ? "Relay queue is full — pick another relay"
        : /Observer not bonded/i.test(msg)
          ? "This relay is no longer bonded — pick another"
          : /Quote expired/i.test(msg)
            ? "Quote expired before confirm — start over"
            : msg.slice(0, 140);
      toast.error(friendly);
      setPlacing(false);
    }
  }

  const canAdvance = {
    0: !!product,
    1: !!selectedObserver && selectedObserver.status === "online",
    2: false,
  }[step];

  const current = STEPS[step];

  return (
    <>
      {/* Header */}
      <motion.div
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, ease: EASE_OUT }}
        className="flex items-center justify-between gap-6 flex-wrap"
      >
        <div>
          <h1 className="text-[20px] font-semibold tracking-[-0.01em]">New order</h1>
          <p className="mt-1 text-[13px] text-muted-foreground/75 leading-relaxed">
            Three quick steps. Amounts stay encrypted end-to-end.
          </p>
        </div>
        <StepPills step={step} />
      </motion.div>

      {/* Step title + description */}
      <div className="mt-8 pb-4 border-b border-white/[0.06]">
        <AnimatePresence mode="wait">
          <motion.div
            key={step}
            initial={{ opacity: 0, y: 2 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -2 }}
            transition={{ duration: 0.2, ease: EASE_OUT }}
          >
            <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-sp/80">
              Step {String(step + 1).padStart(2, "0")} · {current.title}
            </p>
            <p className="mt-1.5 text-[13px] text-muted-foreground/65 leading-relaxed">
              {current.desc}
            </p>
          </motion.div>
        </AnimatePresence>
      </div>

      {/* Step body */}
      <div className="relative mt-8 min-h-[380px] overflow-hidden">
        <AnimatePresence custom={dir} mode="wait" initial={false}>
          <motion.div
            key={step}
            custom={dir}
            variants={stepVariants}
            initial="enter"
            animate="center"
            exit="exit"
          >
            {step === 0 && (
              <ProductStep
                selectedId={product?.id ?? null}
                onSelect={(p) => {
                  setProduct(p);
                  go(1);
                }}
              />
            )}
            {step === 1 && (
              <ObserverStep
                selectedId={observerId}
                onSelect={(id) => {
                  setObserverId(id);
                  go(1);
                }}
              />
            )}
            {step === 2 && product && selectedObserver && (
              <ConfirmStep
                product={product}
                observer={selectedObserver}
                placing={placing}
                hasSealedBalance={hasSealedBalance}
                onPlace={handlePlace}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      {/* Footer */}
      <Footer
        step={step}
        canAdvance={!!canAdvance}
        canBack={step > 0 && !placing}
        isConnected={isConnected}
        onBack={() => go(-1)}
        onNext={() => go(1)}
      />
    </>
  );
}

function StepPills({ step }: { step: number }) {
  return (
    <div className="flex items-center gap-1.5">
      {Array.from({ length: 3 }).map((_, i) => (
        <motion.span
          key={i}
          animate={{
            width: i === step ? 20 : 6,
            backgroundColor: i <= step ? "var(--sp)" : "rgba(255,255,255,0.12)",
          }}
          transition={{ duration: 0.35, ease: EASE_OUT }}
          className="h-[3px] rounded-full"
        />
      ))}
    </div>
  );
}

function Footer({
  step,
  canAdvance,
  canBack,
  isConnected,
  onBack,
  onNext,
}: {
  step: number;
  canAdvance: boolean;
  canBack: boolean;
  isConnected: boolean;
  onBack: () => void;
  onNext: () => void;
}) {
  if (!isConnected) {
    return (
      <div className="mt-10 h-10 rounded-full border border-white/[0.06] text-[12px] text-muted-foreground/60 flex items-center justify-center">
        Connect a wallet to continue
      </div>
    );
  }
  if (step === 0 || step === 2) {
    return (
      <div className="mt-10 flex justify-start">
        <BackButton disabled={!canBack} onClick={onBack} />
      </div>
    );
  }
  return (
    <div className="mt-10 flex items-center justify-between">
      <BackButton disabled={!canBack} onClick={onBack} />
      <motion.button
        onClick={onNext}
        disabled={!canAdvance}
        whileTap={canAdvance ? { scale: 0.97 } : {}}
        transition={{ duration: 0.12 }}
        className="h-9 px-4 text-[13px] font-medium bg-sp text-[#0d0c0a] hover:bg-sp/90 transition-colors rounded-full disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-2"
      >
        Continue
        <ArrowRight className="size-3.5" />
      </motion.button>
    </div>
  );
}

function BackButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="h-8 px-2 inline-flex items-center gap-1.5 text-[12px] font-medium text-muted-foreground/65 hover:text-foreground transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
    >
      <ArrowLeft className="size-3.5" />
      Back
    </button>
  );
}
