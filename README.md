# Sigill

Private checkout using FHE on Ethereum Sepolia. You buy a gift card, and nobody on-chain can see what you bought, how much you paid, or the code you got back.

**Deployed on Ethereum Sepolia**

- Sigill: [`0x83F7…cCFD`](https://sepolia.etherscan.io/address/0x83F700f2d6aD8c504e34549Bb7c5b86cec5acCFD)
- cUSDC: [`0x7c5B…3639`](https://sepolia.etherscan.io/address/0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639) — Zama's **official** ERC-7984 confidential wrapper (cUSDCMock from the on-chain [Confidential Token Wrappers Registry](https://sepolia.etherscan.io/address/0x2f0750Bbb0A246059d80e94c454586a7F27a128e))
- USDC: [`0x9b5C…DFfF`](https://sepolia.etherscan.io/address/0x9b5Cd13b8eFbB58Dc25A05CF411D8056058aDFfF) — the official underlying USDCMock, permissionless capped faucet `mint`

<p align="center">
  <a href="https://www.zama.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/zama-logo-dark.svg" />
      <img src="docs/zama-logo.svg" alt="Zama" width="120" />
    </picture>
  </a>
  <br />
  Powered by <a href="https://www.zama.ai">Zama FHEVM</a>
</p>

## Why Sigill?

> **si · gill** *(noun)*, a seal pressed in wax to keep private correspondence private.

Kings pressed sigills onto letters so couriers couldn't read them. Monks pressed them onto ledgers so the wrong eyes couldn't skim. A sigill was a promise: this is sealed, and opening it without permission means you broke the seal.

That promise mostly vanished from money. Every transaction is a postcard now. The amount, the counterparty, every downstream address, all of it public forever. So we went and made a new seal, pressed in ciphertext instead of wax. It still means the same thing. What you bought is yours, and nobody opens the envelope but you.

## The idea

On-chain payments leak everything. The amount, the counterparty, and every address it touches afterwards. Sigill hides all of that.

Your browser seals the inputs with FHE. You wrap some USDC into Zama's official confidential token (cUSDC), grant the checkout contract ERC-7984 operator status once, and place orders in two transactions. A bonded observer fulfils each order without ever learning a wallet-visible secret, and the gift card code gets delivered through a side-channel only you can open.

**The flow**

1. Buyer wraps USDC into cUSDC via the official ERC-7984 wrapper, and grants Sigill operator status once (`setOperator` — an expiry timestamp, no amount).
2. Buyer encrypts productId + amount client-side, then calls `quoteOrder(encProductId, observer, encAmount, inputProof)`. Both fields enter as `externalEuint64` so neither appears in calldata as plaintext. The contract computes the encrypted total (`price + observerFee + 0.25% platformFee`), stores it under a `pendingId` with a 5-minute TTL, and emits the handle.
3. Buyer calls `confirmOrder(pendingId)`. Sigill, as the buyer's ERC-7984 operator, pulls **exactly the stored encrypted quote** via `confidentialTransferFrom` — the buyer never decrypts, re-encrypts, or approves the total. The wrapper clamps to the buyer's balance, so the pull is the full quote or zero; FHE.eq marks which.
4. The picked observer has FHE decryption permission on just the product ID and the paid amount. They confirm the payment covers the price, buy the card from Reloadly, AES-encrypt the code, pin the ciphertext to IPFS, and FHE-wrap the AES key so only the buyer can open it. The escrowed cUSDC splits at `fulfillOrder`: observer gets `encPaid - platformFee`, treasury gets `platformFee`, both encrypted transfers in the same tx.
5. Buyer performs user decryption (EIP-712) on the AES key via Zama FHEVM, fetches the ciphertext from IPFS, AES-decrypts, reads the code locally.
6. Anyone cashes out with the wrapper's official two-step unwrap: `unwrap` burns an encrypted amount, Zama's oracle publicly decrypts the request handle, `finalizeUnwrap` verifies the KMS proof and releases plain USDC. No observer involved — it's purely wallet ↔ wrapper ↔ oracle.

Explorer only ever sees opaque handles. IPFS only ever sees gibberish. The amount that moved between buyer and observer is an encrypted balance update, so nobody watching the chain can tell how much changed hands.

## What's in the monorepo

```
packages/
  contracts/   Hardhat + Solidity + Zama FHEVM (multi-observer Sigill against
               the official ERC-7984 cUSDC wrapper)
  landing/     Next.js marketing site
  app/         Next.js dApp (wagmi + RainbowKit + @zama-fhe/relayer-sdk/web)
  observer/    Node daemon that watches OrderInProccessed / OrderInQueued,
               decrypts off-chain via @zama-fhe/relayer-sdk/node,
               buys from Reloadly, fulfils on-chain
```

pnpm workspace. Node 20+, pnpm 9+.

## Setup

```bash
pnpm install
cp packages/contracts/.env.example   packages/contracts/.env
cp packages/app/.env.local.example   packages/app/.env.local
```

What you'll need to fill in:

| File | Keys | Where to get them |
|---|---|---|
| `packages/contracts/.env` | `PRIVATE_KEY`, `OBSERVER_PRIVATE_KEY`, `OBSERVER_PRIVATE_KEY_2` | any Ethereum Sepolia wallets funded with test ETH (one deployer + one or two observers) |
| " | `CUSDC_ADDRESS`, `USDC_ADDRESS` | prefilled with Zama's **official** cUSDCMock pair from the Confidential Token Wrappers Registry. USDC is mintable in-app (permissionless faucet, capped per call). |
| " | `RELOADLY_CLIENT_ID` + `_SECRET` | [reloadly.com](https://reloadly.com) Sandbox mode (test cards). Live cards: set `RELOADLY_LIVE_CLIENT_ID` + `_SECRET` + `RELOADLY_ENV=live` instead, see `packages/observer/src/giftcard.ts`. |
| " | `PINATA_JWT`, `PINATA_GATEWAY` | [pinata.cloud](https://pinata.cloud), API Keys |
| " | `SEPOLIA_RPC_URL` | the public endpoint is flaky, prefer Alchemy or Infura or QuickNode. Alchemy free tier works — the daemon chunks `getLogs` to 10-block windows. |
| `packages/app/.env.local` | `NEXT_PUBLIC_SIGILL_ADDRESS`, `NEXT_PUBLIC_CUSDC_ADDRESS`, `NEXT_PUBLIC_USDC_ADDRESS` | populated automatically by `make deploy` (via `scripts/sync-env.mjs` reading `cUSDC.underlying()` as truth for USDC) |
| `packages/observer/.env` | `OBSERVER_FEES` (optional, cUSDC base units, 6 decimals) | flat per-order fee the relay charges. Default `0`. obs2 reads `OBSERVER_FEES_2` from `packages/contracts/.env` instead. |
| `packages/app/.env.local` | `SITE_PASSWORD` (optional) | HTTP Basic Auth gate on the whole dApp via `src/middleware.ts`. Unset = no gate. Set in the hosting env when you want a staged preview behind a single shared password. |

The buyer mints test USDC from the in-app faucet button (the official USDCMock allows up to 1,000,000 per call). Each observer wallet needs at least 0.02 ETH (0.01 bond + gas). The second observer is optional; leave `OBSERVER_PRIVATE_KEY_2` unset to skip it.

## Running stuff

Everything runs from the repo root via `make`. See `make help` for the full list.

```bash
# One-shot: install deps, deploy contracts, register both observers, then
# launch dApp + 2 observers in parallel (Ctrl-C stops everything).
make all

# Or piecemeal:
make setup        # install + deploy + register
make run          # dApp on :3000 plus observer #1 + #2 in parallel
make run-app      # just the dApp
make run-obs1     # just observer #1
make run-obs2     # just observer #2 (uses OBSERVER_PRIVATE_KEY_2)
make register     # idempotent: bond observers that aren't bonded yet
make deploy       # fresh deploy + sync addresses into per-package .env.local
```

`make deploy` runs `hardhat deploy-sigill` — it deploys **only Sigill**, pointed at the official cUSDC wrapper (never redeployed; override with `CUSDC_ADDRESS` for a different registry pair) — then `scripts/sync-env.mjs`, which writes the addresses into `packages/{app,observer}/.env.local`. `cUSDC.underlying()` is queried directly as the source of truth for the USDC address.

`make register` runs `packages/contracts/scripts/register-observers.mjs`, which reads both observer private keys from `packages/contracts/.env` and bonds whichever aren't already at ≥ 0.01 ETH. Safe to re-run.

If you only want the marketing site:

```bash
pnpm landing:dev
```

## What actually stays private

| | Where | Leaks? |
|---|---|---|
| Transaction happened | on-chain | yes |
| Buyer / observer addresses | on-chain | yes |
| Observer bond (0.01 ETH, fixed) | on-chain | yes |
| USDC wrap amount | on-chain | yes (pre-order, unavoidable) |
| Operator grant (Sigill + expiry) | on-chain | yes (no amount — just an authorization) |
| Unwrap amount | on-chain | yes, at finalize (unavoidable — the wrapper pays out plain USDC) |
| **cUSDC payment amount** | on-chain | **no, encrypted balance update** |
| **Product ID** | on-chain | **no, FHE, observer-only** |
| **AES key** | on-chain | **no, FHE, buyer-only** |
| **Gift card code** | IPFS | **no, AES, needs the FHE user-decrypted key** |
| IPFS CID | on-chain | yes, but useless without the key |

Wrap and unwrap are the only places plaintext amounts surface — the token boundary. Everything between flows as encrypted `euint64` balances, and no contract call accepts a plaintext amount or product from the user after wrapping.

## Architecture

![Architecture](docs/architecture.svg)

## The contracts

One contract of ours does the work; the token layer is Zama's.

**cUSDC** is the **official** OpenZeppelin `ERC7984ERC20Wrapper` deployed by Zama and listed in the on-chain Confidential Token Wrappers Registry. We deploy nothing on the token side.

- `wrap(to, amount)` pulls plaintext USDC and mints an encrypted `euint64` balance.
- `setOperator(operator, until)` grants a contract time-boxed transfer rights — the ERC-7984 replacement for encrypted allowances. Sigill needs it once per buyer.
- `confidentialTransferFrom(from, to, euint64)` is the primitive Sigill escrows with: it spends an existing ciphertext handle the caller holds ACL on, so the contract can pull exactly its own stored quote. Insufficient funds silently clamp to 0 rather than revert (standard ERC-7984 semantic — reverts leak information).
- `unwrap(from, to, encAmount, proof)` then `finalizeUnwrap(requestId, cleartext, kmsProof)` is the two-step async burn: the encrypted amount is debited immediately, Zama's decryption oracle publicly decrypts the request handle, and finalize verifies the KMS signatures on-chain before releasing plaintext USDC.

**[Sigill.sol](packages/contracts/contracts/Sigill.sol)** is the checkout. Most of the logic lives in [Observer.sol](packages/contracts/contracts/Observer.sol), the abstract base it inherits from — observer registry, per-observer slot capacity, the order queue.

```solidity
struct Order {
  address buyer;
  address observer;
  euint64 encProductId;   // what to buy, observer decrypts
  euint64 encPaid;        // cUSDC escrowed, observer decrypts to verify
  euint64 platformFee;    // 0.25% cut split to treasury at fulfillment
  euint128 encAesKey;     // AES-128 key for the code, buyer decrypts
  string ipfsCid;         // pointer to AES-encrypted code
  uint256 deadline;
  Status status;          // Pending | Processing | Fulfilled | Refunded | Rejected | Queued
}
```

Checkout is two transactions. `quoteOrder(encProductId, observer, encAmount, inputProof)` takes both productId and amount as `externalEuint64` ciphertexts under a single `inputProof`, so neither value appears in calldata as plaintext (mempool watchers + archive nodes see opaque handles instead of `productId=1, amountUsdc=2_000_000`). The contract computes the encrypted total (`price + observerFee + platformFee`), stores it under a `pendingId` with a 5-minute TTL, and emits `OrderQuoted(pendingId, buyer, observer, productIdHandle, expectedTotalHandle, expiresAt)`. The buyer then calls `confirmOrder(pendingId)`: Sigill, as the buyer's ERC-7984 operator, spends the **stored quote handle itself** via `confidentialTransferFrom` — there is no approve step, no decrypt round-trip, and no buyer-supplied amount to tamper with. The wrapper clamps the pull to the buyer's balance (full quote or zero), and FHE.eq marks which so the fee splits stay consistent. Catalog enforcement (which productIds are real) lives in the observer's `PRODUCT_MAP` — unknown products get rejected at fulfillment with the buyer's escrow refunded.

`confirmOrder` emits **`OrderInProccessed`** when the picked observer had a free slot (status `Pending`) or **`OrderInQueued`** when waitlisted behind an earlier order on the same observer (status `Queued`). Once the head order clears, the next queued one auto-promotes to `Pending` with a fresh deadline.

Three settlement paths. `fulfillOrder` means the observer delivered, escrow splits to observer (`encPaid - platformFee`) and treasury (`platformFee`) in the same tx (status `Fulfilled`). `rejectOrder` is the honest-decline path, escrow returns to the buyer and the bond stays intact (status `Rejected`). `refund` is what the buyer calls after the 10-minute deadline passes; it works on both `Pending` and `Queued` orders and slashes 50% of the observer's bond (status `Refunded`).

Observers publish a flat per-order fee at registration (`registerObserver(uint64 fees)`) and can update it any time via `setObserverFees`. Fees are plaintext `uint64` on the `ObserverDetails` struct so the dApp can render them directly in the relay picker.

Access control uses `FHE.allow(handle, address)` per value. The observer gets ACL on `encProductId` and `encPaid`. The buyer gets ACL on `encAesKey`. That's it.

## The observer

The observer is the off-chain execution layer. It watches the chain, decrypts what it's been granted ACL on via `@zama-fhe/relayer-sdk/node`, and settles gift-card orders. It has **no role in unwrapping** — cUSDC cash-outs go through the official wrapper's oracle flow, wallet-to-wrapper directly.

It's a stateless Node process. Each poll iteration it re-checks on-chain status, so dedupe across restarts is free and there is no database.

Sigill supports multiple observers in parallel. Each has a configurable slot count (capacity for active orders); buyers pick which observer fulfils their order at `placeOrder`. If the picked observer is at capacity, the order is `Queued` and starts the moment the head order clears. The `make all` target runs two observers side-by-side using `OBSERVER_PRIVATE_KEY` and `OBSERVER_PRIVATE_KEY_2`.

**What the daemon does each loop**

1. `provider.getBlockNumber()` to find head.
2. `sigill.queryFilter(OrderInProccessed, …)` and `sigill.queryFilter(OrderInQueued, …)` in parallel, both filtered by this observer's address, chunked to 10-block windows so rate-limited RPCs (Alchemy free tier) never wedge the loop.
3. For each `Pending` order: decrypt `encProductId` + `encPaid` via `client.userDecrypt(...)` (EIP-712), validate `paid ≥ unitPrice` (otherwise `rejectOrder`), buy the card from Reloadly, AES-128-GCM the code, pin the ciphertext to IPFS, FHE-encrypt the AES key, call `fulfillOrder(id, encAesKey, cid)`. `Queued` orders are skipped on this iteration; they'll show up as `Pending` once the head clears.

Reject reasons published on-chain are deliberately generic ("provider error") — Reloadly error bodies can name the product and denomination, which is exactly the metadata the encrypted order protects. Details stay in the local log.

**Run it**

```bash
# from repo root, after make setup
make run-obs1                  # daemon, uses OBSERVER_PRIVATE_KEY
make run-obs2                  # daemon, uses OBSERVER_PRIVATE_KEY_2
# or both in parallel along with the dApp:
make run

# cash-out via the official two-step unwrap (any wallet, no special role):
pnpm --filter @sigill/observer run unwrap

# one-shot utilities:
npx tsx src/manual-fulfill.ts <orderId>   # retry a skipped/errored order
npx tsx src/verify-code.ts <orderId>      # open an order's envelope from the CLI
```

Reloadly and Pinata creds are mandatory for fulfilment.

**Observer docs**

- Package README with run instructions and credential requirements: [packages/observer/README.md](packages/observer/README.md).
- Full multi-observer network design (bond / slash / reputation / dispute layer): [docs/Decentralized Observer System.md](docs/Decentralized%20Observer%20System.md).

## Fees

Wave 4 ships the first half of the [fee model draft](docs/fee-model.md): a flat 0.25% platform fee deducted at fulfillment and routed to a treasury address, plus a per-observer flat fee the relay publishes at registration and the buyer sees in the picker before placing the order. The slashing-to-buyer payout and bond-scales-with-order-size pieces are still proposals, captured in [docs/reputation-and-slashing.md](docs/reputation-and-slashing.md) as the Wave 5 planning surface.

## Catalog

The dApp ships eight brands in the picker. Only one is wired on-chain right now; the rest are display-only ("Coming soon") to signal where the catalog is going without claiming what isn't built yet.

- **App Store & iTunes** — live, routes to Reloadly product 21 ($2 range).
- **Netflix, Spotify, Google Play, Xbox Live, PlayStation, Steam, Roblox** — coming soon. The wizard disables them in the picker and the observer's `PRODUCT_MAP` doesn't carry their Reloadly IDs, so any order that snuck past the UI would be rejected at fulfillment with the buyer's escrow refunded same-tx.

To activate another brand, add its Reloadly product ID to `PRODUCT_MAP_LIVE` in `packages/observer/src/giftcard.ts` and flip `comingSoon: false` in the matching `PRODUCTS` entry on the app + landing. (Catalog enforcement lives off-chain on the observer now — the contract can't see which productId was picked because it arrives as an `externalEuint64` ciphertext, so there's nothing to set on Sigill.)

## Stack

- **Contracts**: Solidity + [Zama FHEVM](https://github.com/zama-ai/fhevm), Hardhat, [@openzeppelin/confidential-contracts](https://github.com/OpenZeppelin/openzeppelin-confidential-contracts) (ERC-7984)
- **Token**: Zama's official cUSDC wrapper from the on-chain Confidential Token Wrappers Registry — we deploy no token contracts
- **Gift cards**: [Reloadly](https://reloadly.com) — sandbox by default, production (real Apple / Netflix / etc. codes) when `RELOADLY_ENV=live`
- **Storage**: IPFS via [Pinata](https://pinata.cloud)
- **Network**: Ethereum Sepolia
- **Frontend**: Next.js, Tailwind v4, shadcn, wagmi + RainbowKit, @zama-fhe/relayer-sdk/web
- **Observer**: Node (tsx), ethers v6, @zama-fhe/relayer-sdk/node
