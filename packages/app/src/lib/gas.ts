import type { Abi, Account, Address, PublicClient } from "viem";

export const GAS_CEILING = {
  usdcMint: 120_000n,
  usdcApprove: 80_000n,

  // FHE on the official ERC-7984 cUSDC wrapper
  cusdcWrap: 700_000n,
  cusdcSetOperator: 120_000n, // plain storage write, no FHE
  cusdcUnwrap: 900_000n, // burn + unwrap request
  cusdcFinalizeUnwrap: 400_000n, // KMS signature check + plain ERC20 transfer

  sigillQuoteOrder: 1_500_000n,
  sigillConfirmOrder: 1_800_000n, // includes the nested confidentialTransferFrom
} as const;

const BUFFER_NUM = 130n;
const BUFFER_DEN = 100n;

export async function simulateAndGetGas<
  TAbi extends Abi,
  TFn extends string,
>(
  publicClient: PublicClient,
  call: {
    address: Address;
    abi: TAbi;
    functionName: TFn;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    args: any;
    account: Account | Address;
    value?: bigint;
  },
  fallback: bigint,
): Promise<bigint> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await publicClient.simulateContract(call as any);

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const estimated = await publicClient.estimateContractGas(call as any);
    const buffered = (estimated * BUFFER_NUM) / BUFFER_DEN;
    return buffered > fallback ? buffered : fallback;
  } catch {
    return fallback;
  }
}
