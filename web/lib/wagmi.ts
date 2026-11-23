/**
 * wagmi v2 config — Base only.
 *
 * Wallet UI: RainbowKit (chosen over ConnectKit because it is the more
 * actively maintained of the two on wagmi v2, ships first-class Coinbase
 * Wallet support including Smart Wallet via `preference`, renders every
 * EIP-6963-announced wallet under "Installed" without extra code, and has a
 * built-in wrong-network state on its ConnectButton that we mirror in
 * NetworkGuard). Theme is customised to the Oilcloth palette in Providers.
 *
 * Discovery: wagmi's `multiInjectedProviderDiscovery` (EIP-6963) is on by
 * default; MetaMask, Rabby, Coinbase extension etc. announce themselves and
 * are connected through the standard `injected` connector.
 *
 * WalletConnect: only enabled when NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is
 * set — RainbowKit refuses an empty project id, and the Coinbase + injected
 * paths do not need it.
 */
import { connectorsForWallets } from "@rainbow-me/rainbowkit";
import { coinbaseWallet, injectedWallet, metaMaskWallet, rainbowWallet, walletConnectWallet } from "@rainbow-me/rainbowkit/wallets";
import { createConfig, http } from "wagmi";
import { base, baseSepolia } from "wagmi/chains";
import { CHAINS } from "@zyo/shared";
import { CHAIN_ID, VIEM_CHAIN } from "./chain";
import { ENV } from "./env";

// The chain follows NEXT_PUBLIC_CHAIN_ID through lib/chain.ts (slice 6): Base, or Base Sepolia for a rehearsal.
if (VIEM_CHAIN.id !== CHAIN_ID) throw new Error("wagmi chain id does not match lib/chain CHAIN_ID");

export const APP_NAME = "Oilskin";

const hasWalletConnect = ENV.walletConnectProjectId.length > 0;

const walletGroups = [
  {
    groupName: "Recommended",
    wallets: hasWalletConnect
      ? [coinbaseWallet, metaMaskWallet, injectedWallet, walletConnectWallet, rainbowWallet]
      : [coinbaseWallet, injectedWallet],
  },
];

coinbaseWallet.preference = "all"; // EOA extension + Smart Wallet

export const connectors = connectorsForWallets(walletGroups, {
  appName: APP_NAME,
  appDescription: "Borrow USDC (a US-dollar token) against your ZEC from an account your wallet owns: bridged ZEC on Solana (built, not yet deployed) or cbZEC on Base (not yet enabled as collateral). cbBTC and WETH on Base work today.",
  projectId: hasWalletConnect ? ENV.walletConnectProjectId : "oilskin-no-walletconnect",
});

/**
 * Test-only mock wallet (see lib/e2e-mock-connector.ts). Deliberately NOT passed through connectorsForWallets,
 * so it never appears in RainbowKit's connect modal; only reachable by calling wagmi's connect() with this
 * instance (components/E2EMockWalletConnector.tsx). The module is required inside a branch whose condition
 * Next replaces with a constant at build time, so a production bundle drops the branch and never includes the
 * mock. The flag must be exactly "1" and the build not production (lib/mock-wallet-flag.ts has the same rule
 * for tests; the condition is written out here so the bundler can see it).
 */
export const e2eMockConnector: typeof import("./e2e-mock-connector").e2eMockConnector | null =
  process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_E2E_MOCK_WALLET === "1"
    ? // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require("./e2e-mock-connector") as typeof import("./e2e-mock-connector")).e2eMockConnector
    : null;

export const wagmiConfig = createConfig({
  chains: [VIEM_CHAIN],
  connectors: e2eMockConnector ? [...connectors, e2eMockConnector] : connectors,
  // One transport per table wagmi's types know about; only VIEM_CHAIN is in `chains`, so only its
  // transport is ever used. The active chain gets ENV.baseRpcUrl, the other its public default.
  transports: {
    [base.id]: http(CHAIN_ID === base.id ? ENV.baseRpcUrl : CHAINS[8453].rpcDefault, { batch: true, timeout: 8_000, retryCount: 1 }),
    [baseSepolia.id]: http(CHAIN_ID === baseSepolia.id ? ENV.baseRpcUrl : CHAINS[84532].rpcDefault, { batch: true, timeout: 8_000, retryCount: 1 }),
  },
  ssr: true,
  multiInjectedProviderDiscovery: true,
});

export const BASE_CHAIN = VIEM_CHAIN;

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
