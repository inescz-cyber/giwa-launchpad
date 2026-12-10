// Read-only smoke test for My GIWA Launchpad (no wallet, no signing, no sends).
// Run: node smoke-readonly.mjs
// Verifies: RPC reachability, V4 core bindings, config read, live launches,
// curve state + quote + migration progress on a real curve.
import {
  AmmoraV4LaunchCurveClient,
  getAmmoraV4ConfigAtBlock,
  giwaSepoliaAutoRouteDeployment,
  verifyAmmoraV4CoreAtBlock,
} from '@ammora-protocol/sdk';
import { createPublicClient, fallback, http, parseAbiItem, parseEther } from 'viem';

const RPC_URL = 'https://sepolia-rpc.giwa.io';
const POCKET_RPC = 'https://giwa-sepolia-testnet.api.pocket.network';
const FACTORY = giwaSepoliaAutoRouteDeployment.contracts.launch.factory;
const REGISTRY = giwaSepoliaAutoRouteDeployment.contracts.launch.configRegistry;

const client = createPublicClient({
  chain: { id: 91342, name: 'GIWA Sepolia', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } },
  transport: fallback([http(RPC_URL), http(POCKET_RPC)]),
});

const LAUNCH_CREATED_EVENT = parseAbiItem(
  'event LaunchCreated(address indexed token, address indexed curve, address indexed creator, uint256 configId, bytes32 configHash, uint16 protocolVersion, string metadataURI)',
);

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const block = await client.getBlockNumber();
check('RPC getBlockNumber', block > 0n, `head #${block}`);

// 1. V4 core bindings vs SDK catalog
try {
  const res = await verifyAmmoraV4CoreAtBlock(client, {
    configRegistry: REGISTRY,
    launchFactory: FACTORY,
    graduationAdapter: giwaSepoliaAutoRouteDeployment.contracts.launch.graduationAdapter,
    feePolicy: giwaSepoliaAutoRouteDeployment.contracts.launch.feePolicy,
  }, block - 10n);
  check('verifyAmmoraV4CoreAtBlock', true, `verified at #${res.asOfBlock}`);
} catch (e) {
  check('verifyAmmoraV4CoreAtBlock', false, String(e).slice(0, 200));
}

// 2. Read a config (READ-ONLY probe of #10 — test observation, NOT for launches)
try {
  const snap = await getAmmoraV4ConfigAtBlock(client, REGISTRY, 10n, block);
  check('getAmmoraV4ConfigAtBlock #10', true, `owner ${snap.identity.owner.slice(0, 10)}…, cliffFee ${snap.config.cliffFeeBps} bps, migrationBaseThreshold ${snap.config.migrationBaseThreshold}, enabled ${snap.enabled}, hash ${snap.configHash.slice(0, 18)}…`);
} catch (e) {
  check('getAmmoraV4ConfigAtBlock #10', false, String(e).slice(0, 200));
}

// 3. Live launches + curve state/quote/progress on the newest one
try {
  const latest = await client.getBlockNumber();
  const logs = await client.getLogs({ address: FACTORY, event: LAUNCH_CREATED_EVENT, fromBlock: latest - 10000n + 1n, toBlock: latest });
  check('LaunchCreated events (last 10k blocks)', logs.length > 0, `${logs.length} found`);
  if (logs.length > 0) {
    const l = logs[logs.length - 1].args;
    const curve = l.curve;
    const c = new AmmoraV4LaunchCurveClient(client, curve, {
      launchFactory: FACTORY,
      feePolicy: giwaSepoliaAutoRouteDeployment.contracts.launch.feePolicy,
    });
    const state = await c.getState();
    check('curve getState', true, `config #${state.configId}, fee ${state.currentFeeBps} bps, baseReserve ${state.baseReserve}, quoteReserve ${state.quoteReserve}`);
    const q = await c.quoteExactInput(parseEther('0.01'), true);
    check('curve quoteExactInput 0.01 ETH buy', q.amountOut > 0n, `out ${q.amountOut}, fee ${q.fee}`);
    const progress = await c.getMigrationProgressAtBlock(latest);
    check('curve getMigrationProgress', true, `${(progress.progressBps / 100).toFixed(2)}% ready=${progress.ready} migrated=${progress.migrated}`);
  }
} catch (e) {
  check('live launches/curve', false, String(e).slice(0, 300));
}

console.log(failures === 0 ? '\nSMOKE OK — all read-only checks passed.' : `\nSMOKE: ${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
