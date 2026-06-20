const required = (key: string): string => {
	const value = process.env[key]
	if (!value) throw new Error(`${key} env var is required`)
	return value
}

export const config = {
	boonAddress: required('BOON_ADDRESS'),
	rpcUrl: process.env.RPC_URL ?? process.env.ZAMA_RPC_URL ?? 'https://devnet.zama.ai',
	privateKey: process.env.PRIVATE_KEY,
	observerPrivateKey: process.env.OBSERVER_PRIVATE_KEY,
} as const
