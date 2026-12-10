# My GIWA Launchpad

Full working token launchpad built with the Ammora SDK on GIWA Sepolia
testnet (chain 91342). Built for the Ammora Season 2 Builder mission
(`ammora.org/waitlist#builder`).

Project preferences: name **"My GIWA Launchpad"**, preferred owner fee **1.5%**
(cliff fee 150 bps, with 1% / 2% / custom presets).

## What it does (working, not a read-only demo)

- **Wallet connection** — injected EIP-1193 wallet (e.g. MetaMask), chain check +
  switch to GIWA Sepolia (91342), ETH + WETH balances.
- **Config** — use an existing on-chain Config (read via
  `getAmmoraV4ConfigAtBlock`, full fee/threshold economics shown), or create
  your own: pick a template Config, the app copies its economics and overrides
  only the four recipients + the fee preset, validates with
  `assertAmmoraV4Config`, simulates with `planCreateAmmoraV4Config`.
- **Launch a token** — name/symbol/metadata/Config → predict token & curve
  (`getAmmoraV4PredictedLaunchAtBlock`) → `buildCreateAmmoraV4Launch`
  (value = pool creation fee from the Config).
- **Trade the bonding curve** — live quote + full plan
  (`AmmoraV4LaunchCurveClient.quoteExactInput` / `planSwapExactInput`) with
  minimum-out, fee and approval requirement. Buys pay native ETH; sells need
  an **exact-amount** ERC-20 approval first (never unlimited).
- **Graduation view** — curve state + migration progress
  (`getState` / `getMigrationProgressAtBlock`) with a progress bar; migration
  plan (`planMigrate`) when ready.
- **Deployment panel** — the official pinned SDK catalog
  (`giwaSepoliaAutoRouteDeployment`) + on-chain verification
  (`verifyAmmoraV4CoreAtBlock`).
- **Live launches** — recent `LaunchCreated` events from the factory.

## Safety rules (built into the app)

- **Every transaction is a preview first** (to, calldata, value, fees, gas
  estimate). Nothing is sent until you click Confirm in the page **and**
  approve in your wallet. Nothing auto-sends.
- **Testnet only.** GIWA Sepolia 91342. No mainnet, no real funds.
- **Config #6 is refused.** Ammora's graduation readiness notice quarantines
  chain 91342 / registry `0x6d04…0aF9` / Config 6 / hash
  `0x6048…e667` — that policy can sell all base inventory and fail migration.
  The app refuses #6 (and its hash) for new launches and warns on any
  template whose `migrationBaseThreshold` is not 0. (Config #10 is only a
  test observation, not an automatic replacement.)
- **No secrets.** No private keys, no `.env`, no seed phrases anywhere. The
  frontend signs only through the connected wallet.
- "Approved Config" in this app means an ID/hash chosen by your own launchpad
  policy — it is not an Ammora-reviewed allowlist (per Ammora docs).

## Official deployment catalog (pinned SDK, slot v4-auto-route-20260917)

From `giwaSepoliaAutoRouteDeployment` (`@ammora-protocol/sdk` 0.3.9, source
commit `258e87b608b8f998e550142531d108e21c7282f6`):

| Contract | Address |
|---|---|
| Launch factory | `0x35353a2Dab7426EcCAe6f5FB267702a542ab68fA` |
| Config registry | `0x6d043014972b87406C4757a5f2d655A24e0b0aF9` |
| Launch fee policy | `0x17B44C14F640fD429740FA3220f47a567c62725C` |
| First-buy executor | `0x1a19a3b0e69b33db3a2f9b2487866b4be04dd451` |
| Graduation adapter | `0xF1A0f23036Aae88EEcecd1D9205Dd78c388fe263` |
| Concentrated factory | `0x9eBD78f3839996014238728b4c9C2f2A4e6759Cb` |
| Concentrated position manager | `0x089163706d9956d7baeCeDF4eAb4aD6CcE7Ca2D6` |
| Concentrated fee controller | `0x71Fea1fb18647986C4e02D0D06BFb6dD2491F6fE` |
| Compounding factory | `0x303EaA3BcF86283CBfe3f0E01290C11452bF91cf` |
| Compounding fee controller | `0x00eaab75E3EA5cc68d39Ba8b7E531a0F822e4A8b` |
| Math module | `0xbF5f52525E7415896bCa7f7cBADcEB294dF173ef` |
| ALMM factory | `0x63c9f1cab865d708a49df5304b59e91474860bde` |
| ALMM position manager | `0xcde333bfa48ba90e6a6db75775488ac34d03e2c8` |
| ALMM bin lens | `0x2e6db44c2743666c858e87f15649354f394cc082` |
| ALMM limit order manager | `0xd2958beac2db8e384a35e79aa96c446c6e811829` |
| ALMM zap router | `0x76f82067d9c4b0a5a56a53f821e4b3bccf67a9bc` |
| ALMM reward manager | `0x94b3c9aa27c076607bc36211083d943173725ae6` |
| ALMM oracle | `0x65933a1b181840bb2d4b1a64624cedce2e7ebb83` |
| ALMM market sync controller | `0xdf040d925dc2abaf02dc3ed3d669e75f9ca0a3dc` |
| Fee-sharing factory | `0xb6131d1f86321c3de61f0e92fe136fa82e078927` |
| Token policy registry | `0xADD644Af3a868Ef4165e04CA5eac280ab5819bE3` |
| Native router | `0xade9E6dEF440E05640ed07c4a701C238B9FB66a8` |
| Execution registry | `0x3CDD7cC246Cc49aEa779E5E589Bd175251617626` |
| Zap router | `0x81f18aD1654A6dFc89388C8FFFFc7BB616a9f6d0` |
| Permit router | `0xd0396d6c5ff4d1238c937b084cd9a3632374cc64` |
| WETH | `0x4200000000000000000000000000000000000006` |
| Token-lock factory | `0x191E814b1f4a6A66377775477671E7890c9Da799` |

Note for cross-checking the Season 2 daily missions: **none** of the
third-party-researched Season 2 app addresses (GIWA ETH Vault, $tAMM token,
$tAMM staking, "Native Router" from a bot repo) appear in this official SDK
catalog — they are app-level contracts, not protocol contracts. In
particular the catalog's official native router is
`0xade9E6dEF440E05640ed07c4a701C238B9FB66a8`, which is **different** from the
bot-repo "Native Router" address. Do not treat bot-repo addresses as
official until matched against the addresses the ammora.org app itself uses
when a wallet is connected.

## Develop

```bash
npm install
npm run build   # typecheck + vite build -> dist/
npm run dev     # local dev server
node smoke-readonly.mjs   # read-only RPC checks (no wallet, no signing)
```

## Testnet walkthrough

1. **Get testnet ETH:** <https://faucet.giwa.io> (0.005 ETH / 24h) or
   <https://faucet.lambda256.io/giwa-sepolia> (0.01 ETH / 24h). Gas is
   ~0.001 gwei — a few 0.001 ETH covers many transactions.
2. **Connect** your wallet (section 0) and switch to GIWA Sepolia (91342).
3. **Config** (section 3): read an existing Config (never #6), or create your
   own from a template Config. Fee preset defaults to 1.5%; if the
   simulation rejects it, try 1% or 2%.
4. **Launch** (section 4): name, symbol, metadata URI, Config ID → predict
   token/curve → build the plan → review (to, value = pool creation fee,
   calldata) → confirm in your wallet.
5. **Trade** (section 5): pick the curve, quote, build the plan, review
   (min-out, fee, approval if selling) → confirm. Buys pay native ETH;
   sells need an exact-amount approval first.
6. **Graduate** (section 6): watch the progress bar. When ready, build the
   migration plan and confirm it. After migration the token trades on the
   ARL pool.
7. **Verify everything** on <https://sepolia-explorer.giwa.io>.

## Deploy

Static site — the contents of `dist/` are served from GitHub Pages
(`https://inescz-cyber.github.io/giwa-launchpad/`).

Built with `@ammora-protocol/sdk` 0.3.9 · GIWA Sepolia 91342 · testnet only.
Docs: <https://docs.ammora.org/#launchpad-builder>.
