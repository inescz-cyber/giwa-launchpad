import {
  AmmoraV4LaunchCurveClient,
  assertAmmoraV4Config,
  buildCreateAmmoraV4Launch,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4PredictedLaunchAtBlock,
  giwaSepoliaAutoRouteDeployment,
  giwaSepoliaTokenLockDeployment,
  parseAmmoraV4ConfigCreatedReceipt,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4MigratedReceipt,
  parseAmmoraV4SwapReceipt,
  planCreateAmmoraV4Config,
  verifyAmmoraV4CoreAtBlock,
} from '@ammora-protocol/sdk';
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  fallback,
  formatEther,
  formatUnits,
  http,
  isAddress,
  parseAbi,
  parseAbiItem,
  parseEther,
  parseUnits,
  type Address,
  type Hash,
  type PublicClient,
  type WalletClient,
} from 'viem';

// ---------------------------------------------------------------------------
// My GIWA Launchpad — full working launchpad on the Ammora SDK (V4 auto-route).
// Wallet connection, Config creation, token launches, bonding-curve buys/sells,
// graduation view. Every transaction is previewed (to, data, value, fees, gas)
// and is only sent after the operator clicks Confirm AND approves in-wallet.
// Testnet only (GIWA Sepolia 91342). No private keys anywhere in this app.
// ---------------------------------------------------------------------------

const RPC_URL = 'https://sepolia-rpc.giwa.io';
const POCKET_RPC = 'https://giwa-sepolia-testnet.api.pocket.network';
const EXPLORER_URL = 'https://sepolia-explorer.giwa.io';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

// Graduation readiness: Config #6 is quarantined by Ammora docs — never use
// it (or its hash) for new launches, even if enabled.
const QUARANTINED_CONFIG_ID = 6n;
const QUARANTINED_CONFIG_HASH = '0x6048908774397e0691bb0e19f72dabb790eb0d892d6081d3622b39e7f738e667';

const giwaSepolia = defineChain({
  id: 91342,
  name: 'GIWA Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL, POCKET_RPC] } },
  blockExplorers: { default: { name: 'GIWA Explorer', url: EXPLORER_URL } },
});

const publicClient: PublicClient = createPublicClient({
  chain: giwaSepolia,
  transport: fallback([http(RPC_URL), http(POCKET_RPC)]),
});

const deployment = giwaSepoliaAutoRouteDeployment;
const launch = deployment.contracts.launch;
const FACTORY = launch.factory;
const REGISTRY = launch.configRegistry;
const FEE_POLICY = launch.feePolicy;
const WETH = deployment.contracts.tokens.wrappedNative;

type V4Config = Parameters<typeof planCreateAmmoraV4Config>[2];
type V4Segment = Parameters<typeof planCreateAmmoraV4Config>[3][number];
type V4Snapshot = Awaited<ReturnType<typeof getAmmoraV4ConfigAtBlock>>;

const ERC20_ABI = parseAbi([
  'function decimals() view returns (uint8)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);

declare global {
  interface Window {
    ethereum?: {
      request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
    };
  }
}

// --- state ------------------------------------------------------------------

let walletClient: WalletClient | null = null;
let account: Address | null = null;
let selectedConfigId: bigint | null = null;
let selectedPoolCreationFee: bigint | null = null;
let templateSnapshot: V4Snapshot | null = null;

// --- tiny DOM helpers -------------------------------------------------------

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function shortAddr(a: string): string {
  return a.length > 13 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

function addrLink(a: string, label?: string): string {
  return `<a href="${EXPLORER_URL}/address/${a}" target="_blank" rel="noopener">${esc(label ?? shortAddr(a))}</a>`;
}

function txLink(h: string): string {
  return `<a href="${EXPLORER_URL}/tx/${h}" target="_blank" rel="noopener">${esc(shortAddr(h))}</a>`;
}

function kvRow(k: string, v: string): string {
  return `<div class="kv-row"><span class="k">${esc(k)}</span><span class="v">${v}</span></div>`;
}

function big(v: bigint): string {
  return v.toString();
}

function setStatus(el: HTMLElement, msg: string, ok = true): void {
  el.textContent = msg;
  el.classList.toggle('err', !ok);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function requireWallet(): Address {
  if (!walletClient || !account) throw new Error('Connect your wallet first (section 0).');
  return account;
}

async function estimateGasText(to: Address, data: `0x${string}`, value: bigint): Promise<string> {
  if (!account) return 'connect a wallet to estimate gas';
  try {
    const gas = await publicClient.estimateGas({ account, to, data, value });
    const price = await publicClient.getGasPrice();
    const fee = gas * price;
    return `${big(gas)} gas × ${formatUnits(price, 9)} gwei ≈ ${formatEther(fee)} ETH`;
  } catch {
    return 'gas estimate failed — your wallet will estimate on send';
  }
}

async function sendTx(tx: { to: Address; data: `0x${string}`; value?: bigint }): Promise<Hash> {
  const from = requireWallet();
  if (!walletClient) throw new Error('Connect your wallet first (section 0).');
  return walletClient.sendTransaction({
    account: from,
    chain: giwaSepolia,
    to: tx.to,
    data: tx.data,
    value: tx.value ?? 0n,
  });
}

async function waitReceipt(hash: Hash) {
  return publicClient.waitForTransactionReceipt({ hash });
}

// --- 0. Wallet ---------------------------------------------------------------

async function connectWallet(): Promise<void> {
  const status = $<HTMLSpanElement>('wallet-status');
  if (!window.ethereum) {
    setStatus(status, 'No injected wallet found. Install MetaMask (or another EIP-1193 wallet) and reload.', false);
    return;
  }
  try {
    walletClient = createWalletClient({ chain: giwaSepolia, transport: custom(window.ethereum) });
    const addrs = await walletClient.requestAddresses();
    if (addrs.length === 0) throw new Error('Wallet returned no accounts.');
    account = addrs[0];
    const chainId = await walletClient.getChainId();
    setStatus(status, chainId === 91342 ? `Connected ${shortAddr(account)} on GIWA Sepolia.` : `Connected ${shortAddr(account)} — wrong chain (${chainId}). Switch to GIWA Sepolia (91342).`, chainId === 91342);
    $<HTMLButtonElement>('switch-chain-btn').disabled = chainId === 91342;
    await refreshWalletInfo();
  } catch (e) {
    setStatus(status, `Connect failed: ${errMsg(e)}`, false);
  }
}

async function refreshWalletInfo(): Promise<void> {
  const out = $<HTMLDivElement>('wallet-info');
  if (!account) {
    out.innerHTML = '';
    return;
  }
  try {
    const [eth, weth, chainId] = await Promise.all([
      publicClient.getBalance({ address: account }),
      publicClient.readContract({ address: WETH, abi: ERC20_ABI, functionName: 'balanceOf', args: [account] }) as Promise<bigint>,
      publicClient.getChainId(),
    ]);
    out.innerHTML = [
      kvRow('Address', addrLink(account, account)),
      kvRow('Chain', `${chainId} ${chainId === 91342 ? '(GIWA Sepolia ✓)' : '(WRONG — switch to 91342)'}`),
      kvRow('ETH balance', `${formatEther(eth)} ETH`),
      kvRow('WETH balance', `${formatEther(weth)} WETH`),
    ].join('');
  } catch (e) {
    out.innerHTML = kvRow('Error', esc(errMsg(e)));
  }
}

async function switchChain(): Promise<void> {
  const status = $<HTMLSpanElement>('wallet-status');
  try {
    if (!walletClient) throw new Error('Connect your wallet first.');
    await walletClient.switchChain({ id: giwaSepolia.id });
    setStatus(status, 'Switched to GIWA Sepolia (91342).');
    $<HTMLButtonElement>('switch-chain-btn').disabled = true;
    await refreshWalletInfo();
  } catch (e) {
    setStatus(status, `Switch failed: ${errMsg(e)} — add GIWA Sepolia (91342, RPC ${RPC_URL}) manually in your wallet.`, false);
  }
}

// --- 1. Live deployment panel (offline SDK catalog) -------------------------

function renderDeployment(): void {
  const d = deployment;
  const rows: string[] = [
    kvRow('Chain', `${esc(d.chain.name)} — id ${d.chain.id}`),
    kvRow('Environment', esc(d.environment)),
    kvRow('Deployment slot', esc(d.slot)),
    kvRow('Source commit', esc(d.sourceCommit)),
    kvRow('Start block', big(d.startBlock)),
    kvRow('RPC', esc(d.chain.rpcUrls[0])),
    kvRow('Explorer', `<a href="${EXPLORER_URL}" target="_blank" rel="noopener">${esc(d.chain.blockExplorerUrl)}</a>`),
    kvRow('Launch factory', addrLink(FACTORY, FACTORY)),
    kvRow('Config registry', addrLink(REGISTRY, REGISTRY)),
    kvRow('Launch fee policy', addrLink(launch.feePolicy, launch.feePolicy)),
    kvRow('First-buy executor', addrLink(launch.firstBuyExecutor, launch.firstBuyExecutor)),
    kvRow('Graduation adapter', addrLink(launch.graduationAdapter, launch.graduationAdapter)),
    kvRow('Concentrated factory', addrLink(launch.concentratedFactory, launch.concentratedFactory)),
    kvRow('Compounding factory', addrLink(launch.compoundingFactory, launch.compoundingFactory)),
    kvRow('Protocol version', String(launch.protocolVersion)),
    kvRow('Native router', addrLink(d.contracts.routers.native, d.contracts.routers.native)),
    kvRow('Execution registry', addrLink(d.contracts.routers.executionRegistry, d.contracts.routers.executionRegistry)),
    kvRow('Zap router', addrLink(d.contracts.routers.zap, d.contracts.routers.zap)),
    kvRow('ALMM factory', addrLink(d.contracts.liquidityMarketMaker.factory, d.contracts.liquidityMarketMaker.factory)),
    kvRow('ALMM position manager', addrLink(d.contracts.liquidityMarketMaker.positionManager, d.contracts.liquidityMarketMaker.positionManager)),
    kvRow('Fee-sharing factory', addrLink(d.contracts.feeSharing.factory, d.contracts.feeSharing.factory)),
    kvRow('Wrapped native (WETH)', addrLink(d.contracts.tokens.wrappedNative, d.contracts.tokens.wrappedNative)),
    kvRow('Token-lock deployment', `chain ${giwaSepoliaTokenLockDeployment.chainId} — factory ${addrLink(giwaSepoliaTokenLockDeployment.factory, giwaSepoliaTokenLockDeployment.factory)}`),
  ];
  $<HTMLDivElement>('deployment-data').innerHTML = rows.join('');
  $<HTMLDivElement>('deployment-data').classList.remove('loading');
}

async function verifyDeployment(): Promise<void> {
  const status = $<HTMLSpanElement>('verify-status');
  const out = $<HTMLDivElement>('verify-result');
  setStatus(status, 'Verifying on-chain…');
  out.innerHTML = '';
  try {
    const block = await publicClient.getBlockNumber();
    const res = await verifyAmmoraV4CoreAtBlock(
      publicClient,
      {
        configRegistry: REGISTRY,
        launchFactory: FACTORY,
        graduationAdapter: launch.graduationAdapter,
        feePolicy: launch.feePolicy,
      },
      block - 10n,
    );
    setStatus(status, `Verified at block ${big(res.asOfBlock)}`);
    out.innerHTML = [
      kvRow('Result', '<strong>Bindings match the SDK catalog</strong> — the on-chain V4 core (registry, factory, graduation adapter, fee policy) is exactly what the SDK ships.'),
      kvRow('Verified at block', big(res.asOfBlock)),
      kvRow('Latest block', big(block)),
    ].join('');
  } catch (e) {
    setStatus(status, `Verification failed: ${errMsg(e)}`, false);
  }
}

// --- 2. Live launches (LaunchCreated events) --------------------------------

const LAUNCH_CREATED_EVENT = parseAbiItem(
  'event LaunchCreated(address indexed token, address indexed curve, address indexed creator, uint256 configId, bytes32 configHash, uint16 protocolVersion, string metadataURI)',
);

interface DiscoveredLaunch {
  token: Address;
  curve: Address;
  creator: Address;
  configId: bigint;
  blockNumber: bigint;
  txHash: string;
}

let discoveredLaunches: DiscoveredLaunch[] = [];

async function loadLaunches(): Promise<void> {
  const status = $<HTMLSpanElement>('launches-status');
  const list = $<HTMLDivElement>('launches-list');
  setStatus(status, 'Reading LaunchCreated events…');
  try {
    const latest = await publicClient.getBlockNumber();
    const span = 10_000n; // public RPC rejects very wide eth_getLogs ranges
    const chunks: Array<Promise<readonly unknown[]>> = [];
    for (let i = 0n; i < 2n; i++) {
      const to = latest - i * span;
      const from = to - span + 1n;
      chunks.push(
        publicClient.getLogs({
          address: FACTORY,
          event: LAUNCH_CREATED_EVENT,
          fromBlock: from,
          toBlock: to,
        }) as Promise<readonly unknown[]>,
      );
    }
    const pages = await Promise.all(chunks);
    const logs = pages.flat() as Array<{
      args: { token: Address; curve: Address; creator: Address; configId: bigint };
      blockNumber: bigint;
      transactionHash: string;
    }>;
    discoveredLaunches = logs
      .map((l) => ({
        token: l.args.token,
        curve: l.args.curve,
        creator: l.args.creator,
        configId: l.args.configId,
        blockNumber: l.blockNumber,
        txHash: l.transactionHash,
      }))
      .sort((a, b) => (a.blockNumber > b.blockNumber ? -1 : 1))
      .slice(0, 10);
    setStatus(status, `${discoveredLaunches.length} launches found (last 20,000 blocks, head #${big(latest)})`);
    if (discoveredLaunches.length === 0) {
      list.innerHTML = '<p>No launches in the scanned window. The factory may be quiet — try again later.</p>';
      return;
    }
    list.innerHTML = discoveredLaunches
      .map(
        (l, i) => `<div class="launch-row" data-i="${i}">
          <div><strong>Token</strong> ${addrLink(l.token)} &nbsp; <strong>Curve</strong> ${addrLink(l.curve)}</div>
          <div>Creator ${addrLink(l.creator)} &middot; Config #${big(l.configId)} &middot; Block ${big(l.blockNumber)} &middot; <a href="${EXPLORER_URL}/tx/${l.txHash}" target="_blank" rel="noopener">tx</a></div>
          <button type="button" data-trade="${i}">Trade this curve</button>
          <button type="button" data-cfg="${i}">Use its Config</button>
        </div>`,
      )
      .join('');
    list.querySelectorAll<HTMLButtonElement>('[data-trade]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const l = discoveredLaunches[Number(btn.dataset.trade)];
        $<HTMLInputElement>('trade-curve').value = l.curve;
        $<HTMLInputElement>('grad-curve').value = l.curve;
        setStatus($<HTMLSpanElement>('trade-status'), `Loaded curve ${shortAddr(l.curve)} (token ${shortAddr(l.token)}, config #${big(l.configId)})`);
        document.getElementById('trade')?.scrollIntoView({ behavior: 'smooth' });
      });
    });
    list.querySelectorAll<HTMLButtonElement>('[data-cfg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const l = discoveredLaunches[Number(btn.dataset.cfg)];
        $<HTMLInputElement>('use-config-id').value = big(l.configId);
        setStatus($<HTMLSpanElement>('use-config-status'), `Config #${big(l.configId)} loaded into section 3-A — click “Read config on-chain”.`);
        document.getElementById('config')?.scrollIntoView({ behavior: 'smooth' });
      });
    });
  } catch (e) {
    setStatus(status, `Failed to read launches: ${errMsg(e)}`, false);
    list.innerHTML = '<p>Could not read launches from the RPC. The deployment panel above still works offline.</p>';
  }
  list.classList.remove('loading');
}

// --- 3. Config ---------------------------------------------------------------

function configSnapshotRows(snap: V4Snapshot): string[] {
  const c = snap.config;
  return [
    kvRow('Config ID', big(snap.configId)),
    kvRow('Config hash', `<code class="wrap">${esc(snap.configHash)}</code>`),
    kvRow('Owner', addrLink(snap.identity.owner, snap.identity.owner)),
    kvRow('Fee claimer', addrLink(snap.identity.feeClaimer, snap.identity.feeClaimer)),
    kvRow('Enabled', snap.enabled ? 'yes' : 'NO — disabled'),
    kvRow('Created at block', big(snap.identity.createdAtBlock)),
    kvRow('Fee policy', addrLink(snap.feePolicy, snap.feePolicy)),
    kvRow('Quote token', addrLink(c.quoteToken, c.quoteToken)),
    kvRow('Cliff fee', `${c.cliffFeeBps} bps (${(c.cliffFeeBps / 100).toFixed(2)}%)`),
    kvRow('Creator share of non-protocol fees', `${c.creatorShareOfNonProtocolBps} bps`),
    kvRow('Pool creation fee', `${formatEther(c.poolCreationFee)} ETH`),
    kvRow('Total supply', big(c.totalSupply)),
    kvRow('Token decimals', String(c.tokenDecimals)),
    kvRow('Migration quote threshold', `${formatEther(c.migrationQuoteThreshold)} ETH`),
    kvRow('Migration base threshold', big(c.migrationBaseThreshold)),
    kvRow('Fee scheduler', `${c.feeSchedulerMode} — ${c.feeNumberOfPeriods} periods × ${c.feePeriodFrequency}s, reduction ${c.feeReductionFactorBps} bps`),
    kvRow('Post-migration fee', `${c.postMigrationFeeBps} bps (compounding ${c.postMigrationCompoundingFeeBps} bps)`),
    kvRow('Segments', `${snap.segments.length} price segment(s)`),
    kvRow('Read at block', big(snap.asOfBlock)),
  ];
}

function quarantineWarnings(configId: bigint, snap: V4Snapshot | null): string[] {
  const warns: string[] = [];
  if (configId === QUARANTINED_CONFIG_ID) {
    warns.push('⛔ Config #6 is QUARANTINED by Ammora (graduation readiness notice) — it can sell all base inventory and fail migration. Do not use it for new launches.');
  }
  if (snap && snap.configHash.toLowerCase() === QUARANTINED_CONFIG_HASH.toLowerCase()) {
    warns.push('⛔ This config hash matches the quarantined #6 policy hash — do not use it for new launches.');
  }
  if (snap && snap.config.migrationBaseThreshold !== 0n) {
    warns.push(`⚠️ Readiness check FAILED: migrationBaseThreshold = ${big(snap.config.migrationBaseThreshold)} (must be 0 for a graduation-qualified policy).`);
  }
  if (snap && !snap.enabled) {
    warns.push('⚠️ This Config is DISABLED on-chain — launches with it will fail.');
  }
  return warns;
}

async function readConfigSnapshot(configId: bigint): Promise<V4Snapshot> {
  const block = await publicClient.getBlockNumber();
  return getAmmoraV4ConfigAtBlock(publicClient, REGISTRY, configId, block);
}

// --- 3-A. Use an existing Config --------------------------------------------

let useConfigSnapshot: V4Snapshot | null = null;

async function readUseConfig(): Promise<void> {
  const status = $<HTMLSpanElement>('use-config-status');
  const out = $<HTMLDivElement>('use-config-result');
  const btn = $<HTMLButtonElement>('select-config-btn');
  btn.disabled = true;
  useConfigSnapshot = null;
  const raw = $<HTMLInputElement>('use-config-id').value.trim();
  const configId = BigInt(raw || '0');
  if (configId <= 0n) {
    setStatus(status, 'Enter a config ID greater than 0.', false);
    return;
  }
  setStatus(status, `Reading config #${big(configId)} from the registry…`);
  try {
    const snap = await readConfigSnapshot(configId);
    useConfigSnapshot = snap;
    const warns = quarantineWarnings(configId, snap);
    setStatus(status, warns.length > 0 ? 'Config read — see warnings below.' : `Config #${big(configId)} exists on-chain.`, warns.length === 0);
    out.innerHTML = [
      ...warns.map((w) => `<div class="warn-banner">${esc(w)}</div>`),
      ...configSnapshotRows(snap),
    ].join('');
    btn.disabled = warns.some((w) => w.startsWith('⛔'));
  } catch (e) {
    setStatus(status, `Config read failed: ${errMsg(e)}`, false);
    out.innerHTML = '';
  }
}

function selectUseConfig(): void {
  const status = $<HTMLSpanElement>('selected-config-status');
  if (!useConfigSnapshot) {
    setStatus(status, 'Read a config first.', false);
    return;
  }
  selectedConfigId = useConfigSnapshot.configId;
  selectedPoolCreationFee = useConfigSnapshot.config.poolCreationFee;
  $<HTMLInputElement>('launch-config').value = big(selectedConfigId);
  setStatus(status, `Selected Config #${big(selectedConfigId)} — cliff fee ${useConfigSnapshot.config.cliffFeeBps} bps, pool creation fee ${formatEther(useConfigSnapshot.config.poolCreationFee)} ETH. It is now the launch Config in section 4.`);
}

// --- 3-B. Create your own Config --------------------------------------------

let feePresetBps = 150;

function setFeePreset(bps: number): void {
  feePresetBps = bps;
  $<HTMLInputElement>('fee-custom').value = String(bps);
  for (const [id, v] of [['fee-100', 100], ['fee-150', 150], ['fee-200', 200]] as const) {
    $(id).classList.toggle('active', v === bps);
  }
  $('fee-custom-btn').classList.toggle('active', ![100, 150, 200].includes(bps));
}

async function readTemplate(): Promise<void> {
  const status = $<HTMLSpanElement>('template-status');
  const out = $<HTMLDivElement>('template-result');
  const btn = $<HTMLButtonElement>('plan-config-btn');
  btn.disabled = true;
  templateSnapshot = null;
  const raw = $<HTMLInputElement>('template-config-id').value.trim();
  const templateId = BigInt(raw || '0');
  if (templateId <= 0n) {
    setStatus(status, 'Enter a template config ID greater than 0.', false);
    return;
  }
  setStatus(status, `Reading template config #${big(templateId)}…`);
  try {
    const snap = await readConfigSnapshot(templateId);
    templateSnapshot = snap;
    const warns = quarantineWarnings(templateId, snap);
    const blocked = warns.some((w) => w.startsWith('⛔'));
    setStatus(status, blocked ? 'Template REFUSED — quarantined policy.' : warns.length > 0 ? 'Template read — see readiness warnings below.' : `Template #${big(templateId)} read. Its economics will be copied; only recipients + fee change.`, !blocked);
    out.innerHTML = [
      ...warns.map((w) => `<div class="warn-banner">${esc(w)}</div>`),
      ...configSnapshotRows(snap),
    ].join('');
    btn.disabled = blocked;
    if (!blocked && account) {
      for (const id of ['cfg-owner', 'cfg-partner', 'cfg-lp', 'cfg-leftover']) {
        const el = $<HTMLInputElement>(id);
        if (!el.value.trim()) el.value = account;
      }
      const cs = $<HTMLInputElement>('creator-share');
      if (!cs.value.trim()) cs.value = String(snap.config.creatorShareOfNonProtocolBps);
    }
  } catch (e) {
    setStatus(status, `Template read failed: ${errMsg(e)}`, false);
    out.innerHTML = '';
  }
}

function resolveRecipient(inputId: string): Address {
  const raw = $<HTMLInputElement>(inputId).value.trim();
  if (raw) {
    if (!isAddress(raw)) throw new Error(`Invalid address in ${inputId}: ${raw}`);
    return raw as Address;
  }
  return requireWallet();
}

async function planConfig(): Promise<void> {
  const status = $<HTMLSpanElement>('plan-config-status');
  const out = $<HTMLDivElement>('plan-config-result');
  out.innerHTML = '';
  if (!templateSnapshot) {
    setStatus(status, 'Read a template config first.', false);
    return;
  }
  let from: Address;
  try {
    from = requireWallet();
  } catch (e) {
    setStatus(status, errMsg(e), false);
    return;
  }
  setStatus(status, 'Building derived config + simulating creation…');
  try {
    const template = templateSnapshot.config;
    const feeBps = Number($<HTMLInputElement>('fee-custom').value || '150');
    if (!Number.isFinite(feeBps) || feeBps < 0 || feeBps > 10000) throw new Error('Fee must be 0–10000 bps.');
    const creatorShareRaw = $<HTMLInputElement>('creator-share').value.trim();
    const creatorShare = creatorShareRaw ? Number(creatorShareRaw) : template.creatorShareOfNonProtocolBps;
    if (!Number.isFinite(creatorShare) || creatorShare < 0 || creatorShare > 10000) throw new Error('Creator share must be 0–10000 bps.');

    const configOwner = resolveRecipient('cfg-owner');
    const partnerRecipient = resolveRecipient('cfg-partner');
    const liquidityPartner = resolveRecipient('cfg-lp');
    const leftoverReceiver = resolveRecipient('cfg-leftover');
    const forceZeroBase = true; // readiness: migrationBaseThreshold must be 0

    const config: V4Config = {
      ...template,
      partnerRecipient,
      cliffFeeBps: feeBps,
      creatorShareOfNonProtocolBps: creatorShare,
      migrationBaseThreshold: forceZeroBase ? 0n : template.migrationBaseThreshold,
      leftoverReceiver,
      liquidityDistribution: { ...template.liquidityDistribution, partner: liquidityPartner },
    };
    const segments: readonly V4Segment[] = templateSnapshot.segments;

    // SDK-side validation (throws on fee-policy violations etc.)
    assertAmmoraV4Config(config, segments);
    // Simulate creation at the current head — gives the expected ID + hash.
    const plan = await planCreateAmmoraV4Config(publicClient, REGISTRY, config, segments, configOwner, from);
    const gasText = await estimateGasText(plan.transaction.to, plan.transaction.data, plan.transaction.value ?? 0n);
    setStatus(status, 'Config plan ready — review below, then confirm in your wallet. Nothing is sent yet.');
    out.innerHTML = `<div class="plan-box"><h3>Transaction preview — create Config</h3>${[
      kvRow('To (config registry)', addrLink(plan.transaction.to, plan.transaction.to)),
      kvRow('Function', '<code>createConfig</code> — planned by <code>planCreateAmmoraV4Config</code>'),
      kvRow('Config owner', addrLink(configOwner, configOwner)),
      kvRow('Partner recipient', addrLink(partnerRecipient, partnerRecipient)),
      kvRow('Liquidity partner', addrLink(liquidityPartner, liquidityPartner)),
      kvRow('Leftover receiver', addrLink(leftoverReceiver, leftoverReceiver)),
      kvRow('Cliff fee (owner fee)', `${feeBps} bps (${(feeBps / 100).toFixed(2)}%) ${feeBps === 150 ? '(preferred 1.5%)' : ''}`),
      kvRow('Creator share', `${creatorShare} bps`),
      kvRow('Migration base threshold', '0 (forced — Ammora readiness check)'),
      kvRow('Expected config ID', big(plan.expectedConfigId)),
      kvRow('Simulated config hash', `<code class="wrap">${esc(plan.simulatedConfigHash)}</code>`),
      kvRow('Fee policy', addrLink(plan.feePolicy, plan.feePolicy)),
      kvRow('Value', `${formatEther(plan.transaction.value ?? 0n)} ETH`),
      kvRow('Gas estimate', esc(gasText)),
      kvRow('Calldata', `<code class="wrap">${esc(plan.transaction.data)}</code>`),
    ].join('')}<button id="confirm-config-btn" type="button" class="confirm-btn">Confirm &amp; send createConfig</button> <span id="confirm-config-status" class="status"></span></div>`;
    $('confirm-config-btn').addEventListener('click', () => void sendConfig(plan.transaction, status));
  } catch (e) {
    setStatus(status, `Config plan failed: ${errMsg(e)} — if the fee was rejected, try another preset (1% / 1.5% / 2%).`, false);
  }
}

async function sendConfig(tx: { to: Address; data: `0x${string}`; value?: bigint }, statusEl: HTMLElement): Promise<void> {
  const cstatus = document.getElementById('confirm-config-status') as HTMLSpanElement | null;
  const btn = document.getElementById('confirm-config-btn') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    const hash = await sendTx(tx);
    if (cstatus) setStatus(cstatus, `Sent ${shortAddr(hash)} — waiting for confirmation…`);
    const receipt = await waitReceipt(hash);
    const parsed = parseAmmoraV4ConfigCreatedReceipt(receipt, REGISTRY);
    if (cstatus) setStatus(cstatus, `Config #${big(parsed.configId)} created!`);
    setStatus(statusEl, `Config #${big(parsed.configId)} created (tx ${shortAddr(hash)}). It is now the launch Config in section 4.`);
    selectedConfigId = parsed.configId;
    selectedPoolCreationFee = null; // re-read on launch plan
    $<HTMLInputElement>('launch-config').value = big(parsed.configId);
    const box = document.querySelector('#plan-config-result .plan-box');
    if (box) {
      box.insertAdjacentHTML('beforeend', [
        kvRow('Receipt', `Config #${big(parsed.configId)} — hash <code class="wrap">${esc(parsed.configHash)}</code>`),
        kvRow('Transaction', txLink(hash)),
        kvRow('Owner', addrLink(parsed.owner, parsed.owner)),
      ].join(''));
    }
  } catch (e) {
    if (cstatus) setStatus(cstatus, `Send failed: ${errMsg(e)}`, false);
    if (btn) btn.disabled = false;
  }
}

// --- 4. Launch a token -------------------------------------------------------

interface MyLaunch {
  token: string;
  curve: string;
  configId: string;
  txHash: string;
  name: string;
  symbol: string;
}

function loadMyLaunches(): MyLaunch[] {
  try {
    return JSON.parse(localStorage.getItem('giwa-launchpad-my-launches') ?? '[]') as MyLaunch[];
  } catch {
    return [];
  }
}

function saveMyLaunch(l: MyLaunch): void {
  const list = loadMyLaunches();
  list.unshift(l);
  try {
    localStorage.setItem('giwa-launchpad-my-launches', JSON.stringify(list.slice(0, 10)));
  } catch {
    // storage unavailable — ignore
  }
  renderMyLaunches();
}

function renderMyLaunches(): void {
  const el = document.getElementById('my-launches');
  if (!el) return;
  const list = loadMyLaunches();
  if (list.length === 0) {
    el.innerHTML = '<p class="hint">No launches from this browser yet.</p>';
    return;
  }
  el.innerHTML = list
    .map(
      (l) => `<div class="launch-row"><strong>${esc(l.name)} (${esc(l.symbol)})</strong> — Token ${addrLink(l.token)} &middot; Curve ${addrLink(l.curve)} &middot; Config #${esc(l.configId)} &middot; ${txLink(l.txHash)}</div>`,
    )
    .join('');
}

async function resolveLaunchConfig(configId: bigint): Promise<{ poolCreationFee: bigint; enabled: boolean }> {
  if (selectedConfigId === configId && selectedPoolCreationFee !== null) {
    return { poolCreationFee: selectedPoolCreationFee, enabled: true };
  }
  const snap = await readConfigSnapshot(configId);
  selectedConfigId = configId;
  selectedPoolCreationFee = snap.config.poolCreationFee;
  return { poolCreationFee: snap.config.poolCreationFee, enabled: snap.enabled };
}

async function predictLaunch(): Promise<void> {
  const status = $<HTMLSpanElement>('launch-status');
  const out = $<HTMLDivElement>('predict-result');
  let creator: Address;
  try {
    creator = requireWallet();
  } catch (e) {
    setStatus(status, errMsg(e), false);
    return;
  }
  const metadataURI = $<HTMLInputElement>('launch-metadata').value.trim();
  const configId = BigInt($<HTMLInputElement>('launch-config').value.trim() || '0');
  if (!metadataURI) {
    setStatus(status, 'Enter a metadata URI first.', false);
    return;
  }
  if (configId <= 0n) {
    setStatus(status, 'Enter a config ID greater than 0.', false);
    return;
  }
  if (configId === QUARANTINED_CONFIG_ID) {
    setStatus(status, 'Config #6 is quarantined — pick another config.', false);
    return;
  }
  setStatus(status, 'Predicting token & curve addresses…');
  try {
    const block = await publicClient.getBlockNumber();
    const pred = await getAmmoraV4PredictedLaunchAtBlock(publicClient, FACTORY, creator, configId, metadataURI, block);
    setStatus(status, `Predicted at block ${big(pred.asOfBlock)} (nonce-sensitive — rebuild right before signing).`);
    out.innerHTML = [
      kvRow('Predicted token', addrLink(pred.token, pred.token)),
      kvRow('Predicted curve', addrLink(pred.curve, pred.curve)),
      kvRow('Predicted at block', big(pred.asOfBlock)),
      kvRow('Note', 'Prediction is nonce-sensitive: if another launch is created first, rebuild it. The confirmed LaunchCreated receipt is the final identity.'),
    ].join('');
  } catch (e) {
    setStatus(status, `Prediction failed: ${errMsg(e)}`, false);
    out.innerHTML = '';
  }
}

async function planLaunch(): Promise<void> {
  const status = $<HTMLSpanElement>('launch-status');
  const out = $<HTMLDivElement>('plan-launch-result');
  out.innerHTML = '';
  let from: Address;
  try {
    from = requireWallet();
  } catch (e) {
    setStatus(status, errMsg(e), false);
    return;
  }
  const name = $<HTMLInputElement>('launch-name').value.trim();
  const symbol = $<HTMLInputElement>('launch-symbol').value.trim();
  const metadataURI = $<HTMLInputElement>('launch-metadata').value.trim();
  const configId = BigInt($<HTMLInputElement>('launch-config').value.trim() || '0');
  const tokenDecimals = Number($<HTMLInputElement>('launch-decimals').value || '18');
  if (!name || !symbol) {
    setStatus(status, 'Enter a token name and symbol.', false);
    return;
  }
  if (!metadataURI) {
    setStatus(status, 'Enter a metadata URI (https://… or ipfs://…).', false);
    return;
  }
  if (configId <= 0n) {
    setStatus(status, 'Enter a config ID greater than 0.', false);
    return;
  }
  if (configId === QUARANTINED_CONFIG_ID) {
    setStatus(status, 'Config #6 is quarantined — pick another config.', false);
    return;
  }
  setStatus(status, 'Building launch plan…');
  try {
    const { poolCreationFee, enabled } = await resolveLaunchConfig(configId);
    if (!enabled) throw new Error(`Config #${big(configId)} is disabled on-chain.`);
    const { data, value } = buildCreateAmmoraV4Launch(
      { name, symbol, metadataURI, creatorMetadataURI: metadataURI, tokenDecimals },
      configId,
      poolCreationFee,
    );
    const gasText = await estimateGasText(FACTORY, data, value);
    setStatus(status, 'Launch plan ready — review below, then confirm in your wallet. Nothing is sent yet.');
    out.innerHTML = `<div class="plan-box"><h3>Transaction preview — create launch</h3>${[
      kvRow('To (launch factory)', addrLink(FACTORY, FACTORY)),
      kvRow('Function', '<code>createLaunch</code> — calldata built by <code>buildCreateAmmoraV4Launch</code>'),
      kvRow('Creator', addrLink(from, from)),
      kvRow('Token name', esc(name)),
      kvRow('Token symbol', esc(symbol)),
      kvRow('Token decimals', String(tokenDecimals)),
      kvRow('Metadata URI', esc(metadataURI)),
      kvRow('Config ID', big(configId)),
      kvRow('Pool creation fee (value)', `${formatEther(value)} ETH`),
      kvRow('Gas estimate', esc(gasText)),
      kvRow('Calldata', `<code class="wrap">${esc(data)}</code>`),
    ].join('')}<button id="confirm-launch-btn" type="button" class="confirm-btn">Confirm &amp; send createLaunch</button> <span id="confirm-launch-status" class="status"></span></div>`;
    $('confirm-launch-btn').addEventListener('click', () =>
      void sendLaunch({ to: FACTORY, data, value }, { name, symbol, configId }, status),
    );
  } catch (e) {
    setStatus(status, `Launch plan failed: ${errMsg(e)}`, false);
  }
}

async function sendLaunch(
  tx: { to: Address; data: `0x${string}`; value?: bigint },
  meta: { name: string; symbol: string; configId: bigint },
  statusEl: HTMLElement,
): Promise<void> {
  const cstatus = document.getElementById('confirm-launch-status') as HTMLSpanElement | null;
  const btn = document.getElementById('confirm-launch-btn') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    const hash = await sendTx(tx);
    if (cstatus) setStatus(cstatus, `Sent ${shortAddr(hash)} — waiting for confirmation…`);
    const receipt = await waitReceipt(hash);
    const parsed = parseAmmoraV4LaunchCreatedReceipt(receipt, FACTORY);
    if (cstatus) setStatus(cstatus, `Launched! Token ${shortAddr(parsed.token)} — curve ${shortAddr(parsed.curve)}.`);
    setStatus(statusEl, `Token ${meta.name} (${meta.symbol}) launched on config #${big(meta.configId)}.`);
    saveMyLaunch({ token: parsed.token, curve: parsed.curve, configId: big(meta.configId), txHash: hash, name: meta.name, symbol: meta.symbol });
    $<HTMLInputElement>('trade-curve').value = parsed.curve;
    $<HTMLInputElement>('grad-curve').value = parsed.curve;
    const box = document.querySelector('#plan-launch-result .plan-box');
    if (box) {
      box.insertAdjacentHTML('beforeend', [
        kvRow('Receipt', `Token ${addrLink(parsed.token, parsed.token)} — Curve ${addrLink(parsed.curve, parsed.curve)}`),
        kvRow('Transaction', txLink(hash)),
        kvRow('Creator', addrLink(parsed.creator, parsed.creator)),
      ].join(''));
    }
  } catch (e) {
    if (cstatus) setStatus(cstatus, `Send failed: ${errMsg(e)}`, false);
    if (btn) btn.disabled = false;
  }
}

// --- 5. Trade the bonding curve ----------------------------------------------

function curveClient(curve: Address): AmmoraV4LaunchCurveClient {
  return new AmmoraV4LaunchCurveClient(publicClient, curve, { launchFactory: FACTORY, feePolicy: FEE_POLICY });
}

async function tokenDecimalsOf(token: Address): Promise<number> {
  try {
    return await publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }) as number;
  } catch {
    return 18;
  }
}

let lastTradePlan: {
  to: Address;
  data: `0x${string}`;
  value: bigint;
  curve: Address;
  baseForQuote: boolean;
  baseDecimals: number;
} | null = null;

async function getTradeQuote(): Promise<void> {
  const status = $<HTMLSpanElement>('trade-status');
  const out = $<HTMLDivElement>('quote-result');
  const planOut = $<HTMLDivElement>('plan-trade-result');
  planOut.innerHTML = '';
  $<HTMLButtonElement>('plan-trade-btn').disabled = true;
  lastTradePlan = null;
  const curveRaw = $<HTMLInputElement>('trade-curve').value.trim();
  if (!isAddress(curveRaw)) {
    setStatus(status, 'Paste a valid launch curve address (pick a launch above).', false);
    return;
  }
  const curve = curveRaw as Address;
  const baseForQuote = $<HTMLSelectElement>('trade-direction').value === 'buy';
  setStatus(status, 'Quoting live from the curve…');
  try {
    const client = curveClient(curve);
    const state = await client.getState();
    const baseDecimals = await tokenDecimalsOf(state.baseToken);
    const rawAmount = $<HTMLInputElement>('trade-amount').value.trim();
    const amountIn = baseForQuote ? parseEther(rawAmount) : parseUnits(rawAmount, baseDecimals);
    const q = await client.quoteExactInput(amountIn, baseForQuote);
    $<HTMLButtonElement>('plan-trade-btn').disabled = false;
    setStatus(status, 'Quote live from the curve contract.');
    out.innerHTML = [
      kvRow('Curve', addrLink(curve, curve)),
      kvRow('Token', addrLink(state.baseToken, state.baseToken)),
      kvRow('Direction', baseForQuote ? 'Buy — pay ETH, receive token' : 'Sell — pay token, receive ETH'),
      kvRow('Current fee', `${state.currentFeeBps} bps (dynamic ${state.currentDynamicFeeBps} bps)`),
      kvRow('Amount in', baseForQuote ? `${formatEther(amountIn)} ETH` : `${formatUnits(amountIn, baseDecimals)} token`),
      kvRow('Amount out (quoted)', baseForQuote ? `${formatUnits(q.amountOut, baseDecimals)} token` : `${formatEther(q.amountOut)} ETH`),
      kvRow('Fee', baseForQuote ? `${formatEther(q.fee)} ETH` : `${formatUnits(q.fee, baseDecimals)} token`),
      kvRow('Amount left unfilled', formatEther(q.amountLeft)),
      kvRow('Next sqrt price (Q64)', big(q.nextSqrtPrice)),
      kvRow('Quoted by', '<code>AmmoraV4LaunchCurveClient.quoteExactInput</code> via the public GIWA RPC — read-only.'),
    ].join('');
    (window as unknown as { __lastQuote?: unknown }).__lastQuote = { amountIn, baseForQuote, baseDecimals };
  } catch (e) {
    setStatus(status, `Quote failed: ${errMsg(e)}`, false);
    out.innerHTML = '';
  }
}

async function planTrade(): Promise<void> {
  const status = $<HTMLSpanElement>('trade-status');
  const out = $<HTMLDivElement>('plan-trade-result');
  out.innerHTML = '';
  let from: Address;
  try {
    from = requireWallet();
  } catch (e) {
    setStatus(status, errMsg(e), false);
    return;
  }
  const saved = (window as unknown as { __lastQuote?: { amountIn: bigint; baseForQuote: boolean; baseDecimals: number } }).__lastQuote;
  if (!saved) {
    setStatus(status, 'Get a quote first.', false);
    return;
  }
  const curveRaw = $<HTMLInputElement>('trade-curve').value.trim();
  if (!isAddress(curveRaw)) {
    setStatus(status, 'Invalid curve address.', false);
    return;
  }
  const curve = curveRaw as Address;
  setStatus(status, 'Building trade plan…');
  try {
    const client = curveClient(curve);
    const slippageBps = Number($<HTMLInputElement>('trade-slippage').value || '100');
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
    const plan = await client.planSwapExactInput({
      includedAmountIn: saved.amountIn,
      baseForQuote: saved.baseForQuote,
      allowPartialFill: true,
      slippageBps,
      recipient: from,
      deadline,
    });
    const needsApproval = plan.approvalRequirement.amount > 0n && plan.approvalRequirement.token !== ZERO_ADDRESS;
    const gasText = await estimateGasText(plan.transaction.to, plan.transaction.data, plan.transaction.value ?? 0n);
    lastTradePlan = { to: plan.transaction.to, data: plan.transaction.data, value: plan.transaction.value ?? 0n, curve, baseForQuote: saved.baseForQuote, baseDecimals: saved.baseDecimals };
    setStatus(status, 'Trade plan ready — review below, then confirm. Nothing is sent yet.');
    const approvalRows = needsApproval
      ? [
          kvRow('Approval needed', `Exact ${formatUnits(plan.approvalRequirement.amount, saved.baseForQuote ? 18 : saved.baseDecimals)} of ${addrLink(plan.approvalRequirement.token)} → spender ${addrLink(plan.approvalRequirement.spender)}`),
          kvRow('Approval note', 'Exact amount only — never unlimited. Approve first, then send the swap.'),
        ]
      : [kvRow('Approval', saved.baseForQuote ? 'None needed — paying with native ETH.' : 'None needed — allowance already covers this swap.')];
    out.innerHTML = `<div class="plan-box"><h3>Transaction preview — ${saved.baseForQuote ? 'buy' : 'sell'}</h3>${[
      kvRow('To (curve)', addrLink(plan.transaction.to, plan.transaction.to)),
      kvRow('Function', '<code>swapExactInput</code> — planned by <code>planSwapExactInput</code>'),
      kvRow('Amount in', saved.baseForQuote ? `${formatEther(saved.amountIn)} ETH` : `${formatUnits(saved.amountIn, saved.baseDecimals)} token`),
      kvRow('Minimum out', saved.baseForQuote ? `${formatUnits(plan.quote.minimumAmountOut, saved.baseDecimals)} token` : `${formatEther(plan.quote.minimumAmountOut)} ETH`),
      kvRow('Quoted out', saved.baseForQuote ? `${formatUnits(plan.quote.amountOut, saved.baseDecimals)} token` : `${formatEther(plan.quote.amountOut)} ETH`),
      kvRow('Fee', saved.baseForQuote ? `${formatEther(plan.quote.fee)} ETH` : `${formatUnits(plan.quote.fee, saved.baseDecimals)} token`),
      kvRow('Slippage', `${slippageBps} bps`),
      kvRow('Recipient', addrLink(from, from)),
      kvRow('Deadline', `${big(deadline)} (unix, +30 min)`),
      kvRow('Value', `${formatEther(plan.transaction.value ?? 0n)} ETH`),
      kvRow('Gas estimate', esc(gasText)),
      kvRow('Calldata', `<code class="wrap">${esc(plan.transaction.data)}</code>`),
      ...approvalRows,
    ].join('')}${needsApproval ? '<button id="approve-trade-btn" type="button">1. Approve exact amount</button> ' : ''}<button id="confirm-trade-btn" type="button" class="confirm-btn" ${needsApproval ? 'disabled' : ''}>${needsApproval ? '2. Send swap' : 'Confirm &amp; send swap'}</button> <span id="confirm-trade-status" class="status"></span></div>`;
    if (needsApproval) {
      $('approve-trade-btn').addEventListener('click', () =>
        void approveTrade(plan.approvalRequirement.token, plan.approvalRequirement.spender, plan.approvalRequirement.amount),
      );
    }
    $('confirm-trade-btn').addEventListener('click', () => void sendTrade(status));
  } catch (e) {
    setStatus(status, `Trade plan failed: ${errMsg(e)}`, false);
  }
}

async function approveTrade(token: Address, spender: Address, amount: bigint): Promise<void> {
  const cstatus = document.getElementById('confirm-trade-status') as HTMLSpanElement | null;
  const btn = document.getElementById('approve-trade-btn') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, amount] });
    const hash = await sendTx({ to: token, data, value: 0n });
    if (cstatus) setStatus(cstatus, `Approval sent ${shortAddr(hash)} — waiting…`);
    await waitReceipt(hash);
    if (cstatus) setStatus(cstatus, 'Approval confirmed — you can now send the swap.');
    const sendBtn = document.getElementById('confirm-trade-btn') as HTMLButtonElement | null;
    if (sendBtn) sendBtn.disabled = false;
  } catch (e) {
    if (cstatus) setStatus(cstatus, `Approval failed: ${errMsg(e)}`, false);
    if (btn) btn.disabled = false;
  }
}

async function sendTrade(statusEl: HTMLElement): Promise<void> {
  const cstatus = document.getElementById('confirm-trade-status') as HTMLSpanElement | null;
  const btn = document.getElementById('confirm-trade-btn') as HTMLButtonElement | null;
  if (!lastTradePlan) {
    if (cstatus) setStatus(cstatus, 'Build a trade plan first.', false);
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const hash = await sendTx(lastTradePlan);
    if (cstatus) setStatus(cstatus, `Sent ${shortAddr(hash)} — waiting for confirmation…`);
    const receipt = await waitReceipt(hash);
    const parsed = parseAmmoraV4SwapReceipt(receipt, lastTradePlan.curve);
    const buy = lastTradePlan.baseForQuote;
    const inStr = buy ? `${formatEther(parsed.requestedAmountIn)} ETH` : `${formatUnits(parsed.requestedAmountIn, lastTradePlan.baseDecimals)} token`;
    const outStr = buy ? `${formatUnits(parsed.amountOut, lastTradePlan.baseDecimals)} token` : `${formatEther(parsed.amountOut)} ETH`;
    const feeStr = buy ? `${formatEther(parsed.fee)} ETH` : `${formatUnits(parsed.fee, lastTradePlan.baseDecimals)} token`;
    if (cstatus) setStatus(cstatus, `Swap confirmed!`);
    setStatus(statusEl, `Swap confirmed — in ${inStr} → out ${outStr}, fee ${feeStr} (tx ${shortAddr(hash)}).`);
    const box = document.querySelector('#plan-trade-result .plan-box');
    if (box) {
      box.insertAdjacentHTML('beforeend', [
        kvRow('Receipt', `Trader ${addrLink(parsed.trader, parsed.trader)} — in ${inStr}, out ${outStr}, fee ${feeStr}, left ${formatEther(parsed.amountLeft)}`),
        kvRow('Transaction', txLink(hash)),
      ].join(''));
    }
  } catch (e) {
    if (cstatus) setStatus(cstatus, `Send failed: ${errMsg(e)}`, false);
    if (btn) btn.disabled = false;
  }
}

// --- 6. Graduation view -------------------------------------------------------

let gradCurve: Address | null = null;

async function checkGraduation(): Promise<void> {
  const status = $<HTMLSpanElement>('grad-status');
  const out = $<HTMLDivElement>('grad-result');
  const planOut = $<HTMLDivElement>('plan-migrate-result');
  planOut.innerHTML = '';
  $<HTMLButtonElement>('plan-migrate-btn').disabled = true;
  gradCurve = null;
  const curveRaw = $<HTMLInputElement>('grad-curve').value.trim();
  if (!isAddress(curveRaw)) {
    setStatus(status, 'Paste a valid launch curve address.', false);
    return;
  }
  const curve = curveRaw as Address;
  setStatus(status, 'Reading curve state…');
  try {
    const client = curveClient(curve);
    const [state, block] = await Promise.all([client.getState(), publicClient.getBlockNumber()]);
    const progress = await client.getMigrationProgressAtBlock(block);
    gradCurve = curve;
    const pct = (progress.progressBps / 100).toFixed(2);
    setStatus(status, progress.migrated ? 'This curve has already migrated.' : progress.ready ? 'Ready to migrate — build the migration plan below.' : `Graduation ${pct}% — not ready yet.`);
    out.innerHTML = [
      kvRow('Curve', addrLink(curve, curve)),
      kvRow('Token', addrLink(state.baseToken, state.baseToken)),
      kvRow('Quote token', addrLink(state.quoteToken, state.quoteToken)),
      kvRow('Creator', addrLink(state.creator, state.creator)),
      kvRow('Status code', String(state.status)),
      kvRow('Current fee', `${state.currentFeeBps} bps (dynamic ${state.currentDynamicFeeBps} bps)`),
      kvRow('Base reserve', formatEther(state.baseReserve)),
      kvRow('Quote reserve', formatEther(state.quoteReserve)),
      kvRow('Migration quote threshold', `${formatEther(state.migrationQuoteThreshold)} ETH`),
      kvRow('Migration base threshold', big(state.migrationBaseThreshold)),
      kvRow('Canonical pool', state.canonicalPool === ZERO_ADDRESS ? 'not created yet' : addrLink(state.canonicalPool, state.canonicalPool)),
      kvRow('Progress', `${pct}% (${formatEther(progress.current)} / ${formatEther(progress.target)} ETH) — ready: ${progress.ready ? 'yes' : 'no'}, migrated: ${progress.migrated ? 'yes' : 'no'}`),
      `<div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, progress.progressBps / 100)}%"></div></div>`,
    ].join('');
    $<HTMLButtonElement>('plan-migrate-btn').disabled = !progress.ready || progress.migrated;
  } catch (e) {
    setStatus(status, `Graduation check failed: ${errMsg(e)}`, false);
    out.innerHTML = '';
  }
}

async function planMigrate(): Promise<void> {
  const status = $<HTMLSpanElement>('grad-status');
  const out = $<HTMLDivElement>('plan-migrate-result');
  out.innerHTML = '';
  if (!gradCurve) {
    setStatus(status, 'Check graduation first.', false);
    return;
  }
  let from: Address;
  try {
    from = requireWallet();
  } catch (e) {
    setStatus(status, errMsg(e), false);
    return;
  }
  void from;
  setStatus(status, 'Building migration plan…');
  try {
    const client = curveClient(gradCurve);
    const plan = await client.planMigrate();
    const gasText = await estimateGasText(plan.transaction.to, plan.transaction.data, plan.transaction.value ?? 0n);
    setStatus(status, 'Migration plan ready — review below, then confirm. Nothing is sent yet.');
    out.innerHTML = `<div class="plan-box"><h3>Transaction preview — migrate (graduate)</h3>${[
      kvRow('To (curve)', addrLink(plan.transaction.to, plan.transaction.to)),
      kvRow('Function', '<code>migrate</code> — planned by <code>planMigrate</code> at block ${big(plan.asOfBlock)}'),
      kvRow('Value', `${formatEther(plan.transaction.value ?? 0n)} ETH`),
      kvRow('Gas estimate', esc(gasText)),
      kvRow('Calldata', `<code class="wrap">${esc(plan.transaction.data)}</code>`),
      kvRow('Note', 'Migration is a separate permissionless transaction after the fill. After it, the token trades on the ARL pool.'),
    ].join('')}<button id="confirm-migrate-btn" type="button" class="confirm-btn">Confirm &amp; send migrate</button> <span id="confirm-migrate-status" class="status"></span></div>`;
    $('confirm-migrate-btn').addEventListener('click', () => void sendMigrate(plan.transaction, gradCurve as Address, status));
  } catch (e) {
    setStatus(status, `Migration plan failed: ${errMsg(e)}`, false);
  }
}

async function sendMigrate(tx: { to: Address; data: `0x${string}`; value?: bigint }, curve: Address, statusEl: HTMLElement): Promise<void> {
  const cstatus = document.getElementById('confirm-migrate-status') as HTMLSpanElement | null;
  const btn = document.getElementById('confirm-migrate-btn') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    const hash = await sendTx(tx);
    if (cstatus) setStatus(cstatus, `Sent ${shortAddr(hash)} — waiting for confirmation…`);
    const receipt = await waitReceipt(hash);
    const parsed = parseAmmoraV4MigratedReceipt(receipt, curve);
    if (cstatus) setStatus(cstatus, 'Migrated!');
    setStatus(statusEl, `Migrated — canonical pool ${shortAddr(parsed.canonicalPool)} (tx ${shortAddr(hash)}).`);
    const box = document.querySelector('#plan-migrate-result .plan-box');
    if (box) {
      box.insertAdjacentHTML('beforeend', [
        kvRow('Receipt', `Canonical pool ${addrLink(parsed.canonicalPool, parsed.canonicalPool)} — base ${formatEther(parsed.baseAmount)}, quote ${formatEther(parsed.quoteAmount)}, liquidity ${big(parsed.liquidity)}`),
        kvRow('Transaction', txLink(hash)),
      ].join(''));
    }
  } catch (e) {
    if (cstatus) setStatus(cstatus, `Send failed: ${errMsg(e)}`, false);
    if (btn) btn.disabled = false;
  }
}

// --- wire up -----------------------------------------------------------------

renderDeployment();
void loadLaunches();
renderMyLaunches();
$('connect-btn').addEventListener('click', () => void connectWallet());
$('switch-chain-btn').addEventListener('click', () => void switchChain());
$('verify-btn').addEventListener('click', () => void verifyDeployment());
$('refresh-launches-btn').addEventListener('click', () => void loadLaunches());
$('read-config-btn').addEventListener('click', () => void readUseConfig());
$('select-config-btn').addEventListener('click', () => selectUseConfig());
$('read-template-btn').addEventListener('click', () => void readTemplate());
$('plan-config-btn').addEventListener('click', () => void planConfig());
$('fee-100').addEventListener('click', () => setFeePreset(100));
$('fee-150').addEventListener('click', () => setFeePreset(150));
$('fee-200').addEventListener('click', () => setFeePreset(200));
$('fee-custom-btn').addEventListener('click', () => setFeePreset(Number($<HTMLInputElement>('fee-custom').value || '150')));
$('predict-btn').addEventListener('click', () => void predictLaunch());
$('plan-launch-btn').addEventListener('click', () => void planLaunch());
$('quote-btn').addEventListener('click', () => void getTradeQuote());
$('plan-trade-btn').addEventListener('click', () => void planTrade());
$('grad-btn').addEventListener('click', () => void checkGraduation());
$('plan-migrate-btn').addEventListener('click', () => void planMigrate());
