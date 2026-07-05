

export const addresses = {
  sigill: (process.env.NEXT_PUBLIC_SIGILL_ADDRESS ?? "") as `0x${string}`,
  cUSDC: (process.env.NEXT_PUBLIC_CUSDC_ADDRESS ?? "") as `0x${string}`,
  USDC: (process.env.NEXT_PUBLIC_USDC_ADDRESS ?? "") as `0x${string}`,
  observer: (process.env.NEXT_PUBLIC_OBSERVER_ADDRESS ?? "") as `0x${string}`,
};

export const observerUrl = process.env.NEXT_PUBLIC_OBSERVER_URL ?? "";

export const assertAddresses = () => {
  const ok = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
  for (const [k, v] of Object.entries(addresses)) {
    if (!ok(v)) throw new Error(`address for ${k} is not set`);
  }
};

// ─── USDC / MockUSDC ─────────────────────────────────────
export const usdcAbi = [
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "approve",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    name: "allowance",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "decimals",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint8" }],
  },
  // MockUSDC extension
  {
    name: "mint",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

// ─── cUSDC — official Zama ERC-7984 wrapper ──────────────

export const cUSDCAbi = [
  {
    name: "confidentialBalanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "bytes32" }], // euint64 handle
  },
  {
    name: "isOperator",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "holder", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ type: "bool" }],
  },

  {
    name: "setOperator",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "operator", type: "address" },
      { name: "until", type: "uint48" },
    ],
    outputs: [],
  },
  {
    name: "wrap",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bytes32" }],
  },
  {
    name: "rate",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "underlying",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },

  {
    name: "unwrap",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "encryptedAmount", type: "bytes32" },
      { name: "inputProof", type: "bytes" },
    ],
    outputs: [{ type: "bytes32" }], // unwrapRequestId
  },
  {
    name: "finalizeUnwrap",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "unwrapRequestId", type: "bytes32" },
      { name: "unwrapAmountCleartext", type: "uint64" },
      { name: "decryptionProof", type: "bytes" },
    ],
    outputs: [],
  },
  {
    name: "unwrapRequester",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "unwrapRequestId", type: "bytes32" }],
    outputs: [{ type: "address" }],
  },
  {
    type: "event",
    name: "UnwrapRequested",
    inputs: [
      { name: "receiver", type: "address", indexed: true },
      { name: "unwrapRequestId", type: "bytes32", indexed: true },
      { name: "amount", type: "bytes32", indexed: false },
    ],
  },
  {
    type: "event",
    name: "UnwrapFinalized",
    inputs: [
      { name: "receiver", type: "address", indexed: true },
      { name: "unwrapRequestId", type: "bytes32", indexed: true },
      { name: "encryptedAmount", type: "bytes32", indexed: false },
      { name: "cleartextAmount", type: "uint64", indexed: false },
    ],
  },
] as const;

// ─── Sigill ──────────────────────────────────────────────
export const sigillAbi = [

  {
    name: "quoteOrder",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "encProductId", type: "bytes32" },
      { name: "observerAddress", type: "address" },
      { name: "encAmount", type: "bytes32" },
      { name: "inputProof", type: "bytes" },
    ],
    outputs: [{ name: "pendingId", type: "uint256" }],
  },

  {
    name: "confirmOrder",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "pendingId", type: "uint256" }],
    outputs: [],
  },

  {
    name: "getOrder",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "orderId", type: "uint256" }],
    outputs: [
      { name: "buyer", type: "address" },
      { name: "observer", type: "address" },
      { name: "encProductId", type: "uint256" },
      { name: "encPaid", type: "uint256" },
      { name: "platformFee", type: "uint256" },
      { name: "encAesKey", type: "uint256" },
      { name: "ipfsCid", type: "string" },
      { name: "deadline", type: "uint256" },
      { name: "status", type: "uint8" },
    ],
  },
  {
    name: "getPendingOrder",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "pendingId", type: "uint256" }],
    outputs: [
      { name: "buyer", type: "address" },
      { name: "observer", type: "address" },
      { name: "encProductId", type: "uint256" },
      { name: "expectedTotal", type: "uint256" },
      { name: "platformFee", type: "uint256" },
      { name: "expiresAt", type: "uint256" },
    ],
  },
  {
    name: "nextOrderId",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "getObserverBondAmount",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "observer", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "MIN_BOND",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "PRICISION",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint32" }],
  },

  {
    name: "getObserverDetail",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [
      {
        type: "tuple[]",
        components: [
          { name: "observerAddress", type: "address" },
          { name: "sucessRate", type: "uint256" },
          { name: "slotLeft", type: "uint256" },
          { name: "soltSize", type: "uint256" },
          { name: "observerFees", type: "uint64" },
        ],
      },
    ],
  },
  {
    name: "setObserverFees",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "newFees", type: "uint64" }],
    outputs: [],
  },
  {
    name: "getObservers",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address[]" }],
  },
  {
    name: "getObserversCount",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "getCompleteness",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "observer", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "getOrderCompleted",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "observer", type: "address" }],
    outputs: [{ type: "uint256" }],
  },

  {
    name: "getOrderFailed",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "observer", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "getQueueLength",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "observer", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "observersQueue",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "observer", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "refund",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "orderId", type: "uint256" }],
    outputs: [],
  },

  {
    type: "event",
    name: "OrderQuoted",
    inputs: [
      { name: "pendingId", type: "uint256", indexed: true },
      { name: "buyer", type: "address", indexed: true },
      { name: "observer", type: "address", indexed: true },
      { name: "productIdHandle", type: "uint256" },
      { name: "expectedTotalHandle", type: "uint256" },
      { name: "expiresAt", type: "uint256" },
    ],
  },

  {
    type: "event",
    name: "OrderInProccessed",
    inputs: [
      { name: "orderId", type: "uint256", indexed: true },
      { name: "buyer", type: "address", indexed: true },
      { name: "productIdHandle", type: "uint256" },
      { name: "paidHandle", type: "uint256" },
      { name: "observer", type: "address" },
      { name: "deadline", type: "uint256" },
    ],
  },
  {
    type: "event",
    name: "OrderInQueued",
    inputs: [
      { name: "orderId", type: "uint256", indexed: true },
      { name: "buyer", type: "address", indexed: true },
      { name: "productIdHandle", type: "uint256" },
      { name: "paidHandle", type: "uint256" },
      { name: "observer", type: "address" },
    ],
  },
  {
    type: "event",
    name: "OrderFulfilled",
    inputs: [
      { name: "orderId", type: "uint256", indexed: true },
      { name: "ipfsCid", type: "string" },
    ],
  },
  {
    type: "event",
    name: "OrderRejected",
    inputs: [
      { name: "orderId", type: "uint256", indexed: true },
      { name: "reason", type: "string" },
    ],
  },
] as const;

export const ORDER_STATUS = [
  "Pending",    // 0
  "Processing", 
  "Fulfilled",  // 2
  "Refunded",   // 3 — buyer reclaimed escrow after deadline
  "Rejected",   // 4 — observer marked invalid (e.g. unknown product)
  "Queued",     
] as const;
export type OrderStatus = (typeof ORDER_STATUS)[number];

export const PRODUCTS = [
  {
    id: 1,
    label: "App Store & iTunes",
    face: 2,
    priceUsdc: 2,
    icon: "https://cdn.simpleicons.org/apple/white",
    comingSoon: false,
  },
  {
    id: 2,
    label: "Netflix",
    face: 20,
    priceUsdc: 20,
    icon: "https://cdn.simpleicons.org/netflix/E50914",
    comingSoon: true,
  },
  {
    id: 3,
    label: "Spotify",
    face: 10,
    priceUsdc: 10,
    icon: "https://cdn.simpleicons.org/spotify/1DB954",
    comingSoon: true,
  },
  {
    id: 4,
    label: "Google Play",
    face: 5,
    priceUsdc: 5,
    icon: "https://cdn.simpleicons.org/googleplay/white",
    comingSoon: true,
  },
  {
    id: 5,
    label: "Xbox Live",
    face: 5,
    priceUsdc: 5,

    icon: "/xbox.png",
    comingSoon: true,
  },
  {
    id: 6,
    label: "PlayStation",
    face: 25,
    priceUsdc: 25,
    icon: "https://cdn.simpleicons.org/playstation/0070D1",
    comingSoon: true,
  },
  {
    id: 7,
    label: "Steam",
    face: 20,
    priceUsdc: 20,
    icon: "https://cdn.simpleicons.org/steam/white",
    comingSoon: true,
  },
  {
    id: 8,
    label: "Roblox",
    face: 10,
    priceUsdc: 10,
    icon: "https://cdn.simpleicons.org/roblox/white",
    comingSoon: true,
  },
] as const;

export type Product = (typeof PRODUCTS)[number];

export type ObserverEntry = {
  id: string; // checksummed address — stable for keying React lists
  address: `0x${string}`;
  ordersCompleted: bigint; // from getOrderCompleted(addr)
  slotLeft: bigint;
  slotSize: bigint;

  feeUsdc: bigint;
  status: "online" | "full";
};

export function toObserverEntry(raw: {
  observerAddress: `0x${string}`;
  slotLeft: bigint;
  soltSize: bigint;
  ordersCompleted: bigint;
  observerFees: bigint;
}): ObserverEntry {
  const slotLeft = raw.slotLeft;
  return {
    id: raw.observerAddress,
    address: raw.observerAddress,
    ordersCompleted: raw.ordersCompleted,
    slotLeft,
    slotSize: raw.soltSize,
    feeUsdc: raw.observerFees,
    status: slotLeft > 0n ? "online" : "full",
  };
}
