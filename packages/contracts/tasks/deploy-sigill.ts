import { task } from 'hardhat/config'
import { HardhatRuntimeEnvironment } from 'hardhat/types'
import { saveDeployment } from './utils'

const OFFICIAL_CUSDC_SEPOLIA = '0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639'

task('deploy-sigill', 'Deploy Sigill against the official Zama cUSDC wrapper').setAction(
	async (_, hre: HardhatRuntimeEnvironment) => {
		const { ethers, network } = hre

		await (hre as any).fhevm.initializeCLIApi()

		const [deployer] = await ethers.getSigners()
		console.log(`Deploying to ${network.name} with ${deployer.address}`)

		// CUSDC_ADDRESS for a different registry pair.
		const cUSDCAddress = process.env.CUSDC_ADDRESS ?? OFFICIAL_CUSDC_SEPOLIA
		console.log(`Using official cUSDC wrapper at ${cUSDCAddress}`)

		const wrapper = await ethers.getContractAt(
			['function underlying() view returns (address)'],
			cUSDCAddress
		)
		const usdcAddress: string = await wrapper.underlying()
		console.log(`  underlying USDC: ${usdcAddress}`)

		console.log('Deploying Sigill...')
		const SigillFactory = await ethers.getContractFactory('Sigill')
		const sigill = await SigillFactory.deploy(cUSDCAddress)
		await sigill.waitForDeployment()
		const sigillAddress = await sigill.getAddress()
		saveDeployment(network.name, 'ConfidentialERC20', cUSDCAddress)
		saveDeployment(network.name, 'MockUSDC', usdcAddress)
		saveDeployment(network.name, 'Sigill', sigillAddress)
		console.log(`  Sigill: ${sigillAddress}`)

		const productIds = (process.env.PRODUCT_IDS ?? '1,2,3')
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((s) => BigInt(s))
		console.log(`Activating products: ${productIds.join(', ')}`)
		for (const pid of productIds) {
			const tx = await (sigill as any).setProductActive(pid, true)
			await tx.wait()
		}
		console.log('  Products activated')
	}
)
