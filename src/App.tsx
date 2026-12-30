import { useEffect, useMemo, useState } from 'react';
import {
  AmmoraDataApiClient,
  AmmoraTokenMarketClient,
  AmmoraV4LaunchCurveClient,
  PreparedExactInputSwap,
  AMMORA_FEE_POLICY_VERSION,
  ammoraLaunchFactoryV4Abi,
  ammoraLaunchPoolV4Abi,
  buildCreateAmmoraV4Launch,
  buildCreateAmmoraV4Config,
  getAmmoraV4NextConfigId,
  parseAmmoraV4ConfigCreatedReceipt,
  getAmmoraV4ConfigAtBlock,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4MigratedReceipt,
  verifyAmmoraV4CoreAtBlock,
  giwaSepoliaAutoRouteDeployment,
  classifyAmmoraV4ExactInputFill,
} from '@ammora-protocol/sdk';
import {
  createPublicClient, createWalletClient, custom, defineChain, encodeFunctionData,
  erc20Abi, formatUnits, http, parseUnits, zeroAddress,
  type Address,
} from 'viem';
import { deriveConfigFromTemplate } from './config-from-template';
import './style.css';

declare global { interface Window { ethereum?: any } }
type WalletChoice = { name: string; provider: any; icon?: string; rdns?: string };

const deployment = giwaSepoliaAutoRouteDeployment;
const launchContracts = deployment.contracts.launch;
const RPC = deployment.chain.rpcUrls[0];
const chain = defineChain({
  id: 91342,
  name: 'GIWA Sepolia',
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [RPC] } },
});
const DATA_API = 'https://ammora-giwa-sepolia-data.fly.dev';
const PREFERRED_OWNER_FEE_PERCENT = 1.5;
const core = {
  configRegistry: launchContracts.configRegistry,
  launchFactory: launchContracts.factory,
  graduationAdapter: launchContracts.graduationAdapter,
  feePolicy: launchContracts.feePolicy,
};
const short = (s?: string) => s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '—';
const firstValue = (o: any, keys: string[]) => { for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== '') return o[k]; return null; };
const displayVolume = (v: any) => v === null ? '—' : typeof v === 'number' ? `${v.toLocaleString(undefined, { maximumFractionDigits: 4 })} WETH` : String(v);
const showError = (e: unknown) => e instanceof Error ? e.message : String(e);
const stringify = (v: unknown) => JSON.stringify(v, (_k, x) => typeof x === 'bigint' ? x.toString() : x, 2);

async function planCurveAtBlock(client: any, curve: Address, p: {
  blockNumber: bigint; tokenIn: Address; amountIn: bigint; recipient: Address;
  deadline: bigint; slippageBps: number; graduationBoundary?: boolean;
}) {
  if (p.amountIn <= 0n || !Number.isSafeInteger(p.slippageBps) || p.slippageBps < 0 || p.slippageBps > 1000) {
    throw new Error('Enter a positive amount and slippage from 0 to 1000 bps.');
  }
  await verifyAmmoraV4CoreAtBlock(client, core, p.blockNumber);
  const sdk = new AmmoraV4LaunchCurveClient(client, curve, core);
  const state = await sdk.getStateAtBlock(p.blockNumber);
  const factoryToken = await client.readContract({
    address: core.launchFactory, abi: ammoraLaunchFactoryV4Abi,
    functionName: 'tokenForCurve', args: [curve], blockNumber: p.blockNumber,
  });
  if (factoryToken === zeroAddress || factoryToken.toLowerCase() !== state.baseToken.toLowerCase()
    || state.feePolicy.toLowerCase() !== core.feePolicy.toLowerCase()
    || state.feePolicyVersion !== AMMORA_FEE_POLICY_VERSION) {
    throw new Error('This curve is not authenticated against the selected GIWA deployment and fee policy.');
  }
  if (state.status !== 1) throw new Error(`Curve is not active (status ${state.status}).`);
  const baseForQuote = p.tokenIn.toLowerCase() === state.baseToken.toLowerCase();
  if (!baseForQuote && p.tokenIn.toLowerCase() !== state.quoteToken.toLowerCase()) {
    throw new Error('Input token is not one of this curve’s assets.');
  }
  const quote = await sdk.quoteExactInputAtBlock(p.amountIn, baseForQuote, p.blockNumber);
  const fill = classifyAmmoraV4ExactInputFill(quote, baseForQuote);
  if (fill.kind === 'terminal-dust') throw new Error('Terminal dust detected. Stop before approval and request operator review.');
  const boundary = p.graduationBoundary === true;
  if (boundary ? fill.kind !== 'graduation-boundary' : fill.kind !== 'full') {
    throw new Error(`Unexpected ${fill.kind} fill. Ordinary trades must fill fully; graduation-boundary trades require a separate review.`);
  }
  const minimum = quote.amountOut * BigInt(10_000 - p.slippageBps) / 10_000n;
  const minimumAmountOut = minimum === 0n ? 1n : minimum;
  return {
    state, quote: { ...quote, minimumAmountOut }, fill, baseForQuote,
    tokenOut: baseForQuote ? state.quoteToken : state.baseToken,
    transaction: {
      to: curve,
      data: encodeFunctionData({
        abi: ammoraLaunchPoolV4Abi,
        functionName: 'swapExactInput',
        args: [p.amountIn, minimumAmountOut, baseForQuote, fill.allowPartialFill, p.recipient, p.deadline],
      }),
    },
    approvalRequirements: [{ token: p.tokenIn, spender: curve, amount: quote.amountIn }],
  };
}

export default function App() {
  const [account, setAccount] = useState<Address | ''>('');
  const [activeProvider, setActiveProvider] = useState<any>(null);
  const [walletChoices, setWalletChoices] = useState<WalletChoice[]>([]);
  const [showWalletPicker, setShowWalletPicker] = useState(false);
  const [chainId, setChainId] = useState<number | null>(null);
  const [tab, setTab] = useState('Explore');
  const [launches, setLaunches] = useState<any[]>([]);
  const [launchpads, setLaunchpads] = useState<any[]>([]);
  const [launchpadsLoading, setLaunchpadsLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState('Connect Rabby or MetaMask to start.');
  const [busy, setBusy] = useState(false);
  const [configId, setConfigId] = useState('');
  const [configEntry, setConfigEntry] = useState<any>(null);
  const [templateId, setTemplateId] = useState('');
  const [saleSupply, setSaleSupply] = useState('');
  const [quoteThreshold, setQuoteThreshold] = useState('');
  const [templates, setTemplates] = useState<any[]>([]);
  const [templateEntry, setTemplateEntry] = useState<any>(null);
  const [configPlan, setConfigPlan] = useState<any>(null);
  const [configResult, setConfigResult] = useState<any>(null);
  const [tokenName, setTokenName] = useState('GIWA PUMP');
  const [tokenSymbol, setTokenSymbol] = useState('GIPUMP');
  const [tokenImagePreview, setTokenImagePreview] = useState('https://irfanzaib174.github.io/GIWA-PUMP/giwa-pump-logo.svg');
  const [tokenImageName, setTokenImageName] = useState('GIWA PUMP Regal Lion Logo');
  const [tokenDescription, setTokenDescription] = useState('A community token launched on GIWA Sepolia with GIWA PUMP.');
  const [tokenDecimals, setTokenDecimals] = useState('9');
  const [launchPlan, setLaunchPlan] = useState<any>(null);
  const [launchResult, setLaunchResult] = useState<any>(null);
  const [curve, setCurve] = useState('');
  const [selectedMarketToken, setSelectedMarketToken] = useState<any>(null);
  const [direction, setDirection] = useState<'buy' | 'sell'>('buy');
  const [amount, setAmount] = useState('');
  const [slippage, setSlippage] = useState('50');
  const [prepared, setPrepared] = useState<any>(null);
  const [tradeResult, setTradeResult] = useState<any>(null);
  const [migrationPlan, setMigrationPlan] = useState<any>(null);
  const [migrationResult, setMigrationResult] = useState<any>(null);
  const [migrationCurve, setMigrationCurve] = useState('');
  const [expanded, setExpanded] = useState(false);

  const publicClient = useMemo(() => createPublicClient({ chain, transport: http(RPC, { retryCount: 1 }) }), []);
  const walletClient = useMemo(() => account && activeProvider
    ? createWalletClient({ chain, account, transport: custom(activeProvider) }) : null, [account, chainId, activeProvider]);

  const identifyWallet = (provider: any, info?: any): WalletChoice => {
    const rdns = String(info?.rdns || '').toLowerCase();
    const rawName = String(info?.name || '');
    // Prefer EIP-6963 identity: Rabby may expose isMetaMask for compatibility.
    const isMetaMask = rdns === 'io.metamask' || rdns.includes('metamask');
    const isRabby = !isMetaMask && (rdns.includes('rabby') || provider?.isRabby === true);
    const fallbackMetaMask = !isRabby && !isMetaMask && provider?.isMetaMask === true;
    return {
      name: isRabby ? 'Rabby' : (isMetaMask || fallbackMetaMask) ? 'MetaMask' : (rawName || 'Browser wallet'),
      provider,
      icon: info?.icon,
      rdns: isRabby ? 'com.rabby' : (isMetaMask || fallbackMetaMask) ? 'io.metamask' : (rdns || undefined),
    };
  };

  function addWalletChoice(choice: WalletChoice) {
    if (!choice.provider) return;
    setWalletChoices(previous => {
      const identity = (choice.rdns || choice.name).trim().toLowerCase();
      if (previous.some(x => x.provider === choice.provider
        || (x.rdns || x.name).trim().toLowerCase() === identity)) return previous;
      return [...previous, choice];
    });
  }

  useEffect(() => {
    const onAnnounce = (event: any) => {
      const detail = event?.detail;
      if (detail?.provider) addWalletChoice(identifyWallet(detail.provider, detail.info));
    };
    window.addEventListener('eip6963:announceProvider', onAnnounce as EventListener);
    window.dispatchEvent(new Event('eip6963:requestProvider'));

    const injected = [
      ...(Array.isArray(window.ethereum?.providers) ? window.ethereum.providers : []),
      ...(window.ethereum ? [window.ethereum] : []),
    ];
    injected.forEach((provider: any) => addWalletChoice(identifyWallet(provider)));
    return () => window.removeEventListener('eip6963:announceProvider', onAnnounce as EventListener);
  }, []);

  function openWalletPicker() {
    setShowWalletPicker(true);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    const injected = [
      ...(Array.isArray(window.ethereum?.providers) ? window.ethereum.providers : []),
      ...(window.ethereum ? [window.ethereum] : []),
    ];
    injected.forEach((provider: any) => addWalletChoice(identifyWallet(provider)));
  }

  async function connect(provider: any) {
    try {
      if (!provider) throw new Error('Wallet provider not found. Install Rabby or MetaMask.');
      const accounts = await provider.request({ method: 'eth_requestAccounts' });
      const currentChain = await provider.request({ method: 'eth_chainId' });
      setActiveProvider(provider);
      setAccount((accounts?.[0] ?? '') as Address | '');
      setChainId(parseInt(currentChain, 16));
      setShowWalletPicker(false);
      setNotice('Wallet connected.');
    } catch (e) { setNotice(showError(e)); }
  }
  async function switchNetwork() {
    try {
      if (!activeProvider) throw new Error('Connect Rabby or MetaMask first.');
      try {
        await activeProvider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x164ce' }] });
      } catch (switchError: any) {
        if (switchError?.code !== 4902) throw switchError;
        await activeProvider.request({
          method: 'wallet_addEthereumChain',
          params: [{
            chainId: '0x164ce',
            chainName: 'GIWA Sepolia',
            nativeCurrency: deployment.chain.nativeCurrency,
            rpcUrls: [RPC],
            blockExplorerUrls: ['https://sepolia-explorer.giwa.io'],
          }],
        });
      }
      const c = await activeProvider.request({ method: 'eth_chainId' });
      setChainId(parseInt(c, 16));
      setNotice('GIWA Sepolia selected.');
    } catch (e) { setNotice(showError(e)); }
  }
  function handleTokenImage(file?: File) {
    if (!file) return;
    if (!file.type.startsWith('image/')) { setNotice('Choose an image file (PNG, JPG, WEBP or SVG).'); return; }
    if (file.size > 100 * 1024) { setNotice('For an on-chain metadata image, choose a logo of 100 KB or smaller.'); return; }
    const reader = new FileReader();
    reader.onload = () => { setTokenImagePreview(String(reader.result || '')); setTokenImageName(file.name); };
    reader.onerror = () => setNotice('Could not read the selected image.');
    reader.readAsDataURL(file);
  }
  function disconnect() { setAccount(''); setChainId(null); setActiveProvider(null); setPrepared(null); setLaunchPlan(null); setMigrationPlan(null); setNotice('Wallet disconnected from this app.'); }

  useEffect(() => {
    const onAccounts = (a: string[]) => setAccount((a?.[0] ?? '') as Address | '');
    const onChain = (c: string) => setChainId(parseInt(c, 16));
    activeProvider?.on?.('accountsChanged', onAccounts);
    activeProvider?.on?.('chainChanged', onChain);
    return () => { activeProvider?.removeListener?.('accountsChanged', onAccounts); activeProvider?.removeListener?.('chainChanged', onChain); };
  }, [activeProvider]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const api = new AmmoraDataApiClient(DATA_API);
        const result: any = await api.getLaunches({ chainId: 91_342n });
        const rows = Array.isArray(result) ? result : result?.launches ?? [];
        if (!cancelled) setLaunches(rows);
      } catch (e) { if (!cancelled) setNotice(`Launch index unavailable: ${showError(e)}`); }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const market = new AmmoraTokenMarketClient(DATA_API);
        const result: any = await market.getMarketLaunchpads({ chainId: 91_342n });
        const rows = Array.isArray(result) ? result : result?.launchpads ?? result?.items ?? result?.data ?? [];
        if (!cancelled) setLaunchpads(rows);
      } catch (e) {
        if (!cancelled) setLaunchpads([]);
        console.warn('Launchpad leaderboard unavailable:', showError(e));
      } finally { if (!cancelled) setLaunchpadsLoading(false); }
    })();
    return () => { cancelled = true; };
  }, []);

  function navigateTo(nextTab: string) {
    setTab(nextTab);
    window.requestAnimationFrame(() => document.getElementById('tab-content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  const filtered = useMemo(() => launches.filter((x: any) =>
    `${x.name ?? ''} ${x.symbol ?? ''} ${x.token ?? x.address ?? ''}`.toLowerCase().includes(search.toLowerCase())), [launches, search]);

  async function refreshTemplates() {
    if (!account || chainId !== 91342) throw new Error('Connect your wallet and switch to GIWA Sepolia first.');
    setBusy(true);
    try {
      const block = await publicClient.getBlock({ blockTag: 'latest' });
      await verifyAmmoraV4CoreAtBlock(publicClient as any, core, block.number);
      const nextId = await getAmmoraV4NextConfigId(publicClient as any, launchContracts.configRegistry, block.number);
      const upper = nextId > 17n ? 17n : nextId;
      const rows: any[] = [];
      for (let id = 1n; id < upper; id++) {
        const entry = await getAmmoraV4ConfigAtBlock(publicClient as any, launchContracts.configRegistry, id, block.number);
        if (entry.enabled) rows.push({ id: id.toString(), migrationMode: String(entry.config.migrationMode), tokenDecimals: entry.config.tokenDecimals, quoteToken: entry.config.quoteToken, quoteThreshold: String(entry.config.migrationQuoteThreshold), owner: entry.identity.owner });
      }
      setTemplates(rows);
      setNotice(rows.length ? `Found ${rows.length} enabled Config template(s) at block ${block.number}. Inspect the economics before choosing one.` : 'No enabled Config templates found on this deployment.');
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function inspectTemplate() {
    if (!account || chainId !== 91342) throw new Error('Connect your wallet and switch to GIWA Sepolia first.');
    if (!/^\\d+$/.test(templateId) || BigInt(templateId) <= 0n) throw new Error('Enter a positive Template Config ID.');
    setBusy(true); setTemplateEntry(null); setConfigPlan(null);
    try {
      const block = await publicClient.getBlock({ blockTag: 'latest' });
      await verifyAmmoraV4CoreAtBlock(publicClient as any, core, block.number);
      const entry = await getAmmoraV4ConfigAtBlock(publicClient as any, launchContracts.configRegistry, BigInt(templateId), block.number);
      if (!entry.enabled) throw new Error('This template Config is disabled.');
      const quoteDecimals = await publicClient.readContract({ address: entry.config.quoteToken, abi: erc20Abi, functionName: 'decimals', blockNumber: block.number });
      setTemplateEntry({ ...entry, snapshotBlock: block.number, quoteDecimals });
      setNotice(`Template #${templateId} inspected. Review its inherited fees, recipients and graduation rules before creating your own Config.`);
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function previewConfigRegistration() {
    setBusy(true); setConfigPlan(null); setConfigResult(null);
    try {
      if (!account || !walletClient) throw new Error('Connect the Config owner wallet.');
      if (chainId !== 91342) throw new Error('Switch to GIWA Sepolia.');
      if (!templateEntry) throw new Error('Inspect an enabled template Config first.');
      if (!/^\\d+(\\.\\d+)?$/.test(saleSupply) || !/^\\d+(\\.\\d+)?$/.test(quoteThreshold)) throw new Error('Enter positive sale supply and quote threshold amounts.');
      const block = await publicClient.getBlock({ blockTag: 'latest' });
      await verifyAmmoraV4CoreAtBlock(publicClient as any, core, block.number);
      const latestTemplate = await getAmmoraV4ConfigAtBlock(publicClient as any, launchContracts.configRegistry, BigInt(templateId), block.number);
      if (!latestTemplate.enabled || latestTemplate.configHash !== templateEntry.configHash) throw new Error('Template changed or is disabled. Inspect it again.');
      const saleRaw = parseUnits(saleSupply, Number(latestTemplate.config.tokenDecimals));
      const quoteRaw = parseUnits(quoteThreshold, Number(templateEntry.quoteDecimals));
      const { config, curve } = deriveConfigFromTemplate(latestTemplate, saleRaw, quoteRaw);
      const tx = buildCreateAmmoraV4Config(config, curve, account);
      const request = { account, to: launchContracts.configRegistry, data: tx.data };
      await publicClient.call({ account, to: launchContracts.configRegistry, data: tx.data, blockNumber: block.number });
      const gas = await publicClient.estimateGas({ account, to: launchContracts.configRegistry, data: tx.data });
      setConfigPlan({ request, blockNumber: block.number, templateId, saleRaw, quoteRaw, config, curve, gas, configHash: latestTemplate.configHash });
      setNotice('New Config registration simulated. Review inherited fees, recipient and graduation economics, then confirm in your wallet.');
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function confirmConfigRegistration() {
    if (!configPlan || !walletClient || !account) return;
    setBusy(true);
    try {
      const hash = await walletClient.sendTransaction(configPlan.request);
      setNotice(`Config registration submitted: ${hash}. Waiting for confirmation…`);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2 });
      if (receipt.status !== 'success') throw new Error('Config registration transaction reverted.');
      const created = parseAmmoraV4ConfigCreatedReceipt(receipt as any, launchContracts.configRegistry);
      const confirmed = await getAmmoraV4ConfigAtBlock(publicClient as any, launchContracts.configRegistry, created.configId, receipt.blockNumber);
      if (confirmed.configHash !== created.configHash || confirmed.identity.owner.toLowerCase() !== created.owner.toLowerCase() || confirmed.identity.feeClaimer.toLowerCase() !== created.feeClaimer.toLowerCase()) {
        throw new Error('Created Config receipt does not match the canonical registry record.');
      }
      setConfigId(created.configId.toString());
      setConfigEntry({ ...confirmed, snapshotBlock: receipt.blockNumber });
      setConfigResult({ hash, ...created });
      setConfigPlan(null);
      setTokenDecimals(String(confirmed.config.tokenDecimals));
      setNotice(`Config #${created.configId} registered and verified. You can now prepare your token launch.`);
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function loadConfig() {
    if (!account) throw new Error('Connect the Config owner or Creator wallet first.');
    if (chainId !== 91342) throw new Error('Switch to GIWA Sepolia first.');
    if (!/^\d+$/.test(configId) || BigInt(configId) <= 0n) throw new Error('Enter a valid registered Config ID.');
    const block = await publicClient.getBlock({ blockTag: 'latest' });
    await verifyAmmoraV4CoreAtBlock(publicClient as any, core, block.number);
    const entry = await getAmmoraV4ConfigAtBlock(publicClient as any, launchContracts.configRegistry, BigInt(configId), block.number);
    if (!entry.enabled) throw new Error('This Config is disabled and cannot be used for a new launch.');
    setConfigEntry({ ...entry, snapshotBlock: block.number });
    setTokenDecimals(String(entry.config.tokenDecimals));
    setNotice(`Config #${configId} verified at block ${block.number}.`);
  }

  async function previewLaunch() {
    setBusy(true); setLaunchPlan(null); setLaunchResult(null);
    try {
      if (!account || !walletClient) throw new Error('Connect your Creator wallet.');
      if (chainId !== 91342) throw new Error('Switch to GIWA Sepolia.');
      if (!configEntry) throw new Error('Load and verify a registered Config first.');
      if (!tokenName.trim() || !/^[A-Za-z0-9]{2,10}$/.test(tokenSymbol.trim())) throw new Error('Enter a token name and a 2–10 character symbol.');
      const decimals = Number(tokenDecimals);
      if (decimals !== configEntry.config.tokenDecimals || decimals < 6 || decimals > 9) throw new Error('Token decimals must match the immutable Config (6–9).');
      const block = await publicClient.getBlock({ blockTag: 'latest' });
      await verifyAmmoraV4CoreAtBlock(publicClient as any, core, block.number);
      const entry = await getAmmoraV4ConfigAtBlock(publicClient as any, launchContracts.configRegistry, BigInt(configId), block.number);
      if (!entry.enabled || entry.configHash !== configEntry.configHash) throw new Error('Config changed or is no longer enabled. Reload it before continuing.');
      const inlineMetadata = { name: tokenName.trim(), symbol: tokenSymbol.trim().toUpperCase(), description: tokenDescription.trim(), image: tokenImagePreview || 'https://irfanzaib174.github.io/GIWA-PUMP/giwa-pump-logo.svg' };
      const generatedMetadataUri = 'data:application/json;base64,' + btoa(unescape(encodeURIComponent(JSON.stringify(inlineMetadata))));
      const tx: any = buildCreateAmmoraV4Launch({ name: tokenName.trim(), symbol: tokenSymbol.trim().toUpperCase(), metadataURI: generatedMetadataUri, creatorMetadataURI: generatedMetadataUri, tokenDecimals: decimals }, BigInt(configId), entry.config.poolCreationFee);
      const request = { account, to: launchContracts.factory, ...tx };
      const simulation = await publicClient.call({ account, to: launchContracts.factory, data: tx.data, value: tx.value ?? 0n, blockNumber: block.number });
      const gas = await publicClient.estimateGas({ account, to: launchContracts.factory, data: tx.data, value: tx.value ?? 0n });
      const nativeFee = tx.value ?? 0n;
      setLaunchPlan({ request, blockNumber: block.number, configHash: entry.configHash, configId, tokenName: tokenName.trim(), tokenSymbol: tokenSymbol.trim().toUpperCase(), tokenDescription: tokenDescription.trim(), tokenImage: tokenImagePreview, decimals, nativeFee, gas, simulation: simulation.data ?? 'Simulation succeeded' });
      setNotice('Launch transaction simulated. Review the plan, then confirm to open your wallet.');
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function confirmLaunch() {
    if (!launchPlan || !walletClient || !account) return;
    setBusy(true);
    try {
      const hash = await walletClient.sendTransaction(launchPlan.request);
      setNotice(`Launch submitted: ${hash}. Waiting for confirmation…`);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2 });
      if (receipt.status !== 'success') throw new Error('Launch transaction reverted.');
      const created = parseAmmoraV4LaunchCreatedReceipt(receipt as any, launchContracts.factory);
      if (created.configId !== BigInt(configId) || created.configHash !== launchPlan.configHash) throw new Error('Launch receipt does not match the selected Config.');
      setLaunchResult({ hash, blockNumber: receipt.blockNumber, ...created });
      setLaunchPlan(null);
      setCurve(created.curve);
      setNotice('Token launch confirmed and reconciled from its canonical receipt.');
      const api = new AmmoraDataApiClient(DATA_API);
      const result: any = await api.getLaunches({ chainId: 91_342n });
      setLaunches(Array.isArray(result) ? result : result?.launches ?? []);
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function previewTrade() {
    setBusy(true); setPrepared(null); setTradeResult(null);
    try {
      if (!account || !walletClient) throw new Error('Connect your trader wallet.');
      if (chainId !== 91342) throw new Error('Switch to GIWA Sepolia.');
      if (!/^0x[0-9a-fA-F]{40}$/.test(curve)) throw new Error('Enter a valid bonding-curve address.');
      if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error('Enter a valid positive amount.');
      const blockNumber = await publicClient.getBlockNumber();
      const sdk = new AmmoraV4LaunchCurveClient(publicClient as any, curve as Address, core);
      const state = await sdk.getStateAtBlock(blockNumber);
      const tokenIn = (direction === 'buy' ? state.quoteToken : state.baseToken) as Address;
      const decimals = await publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'decimals' });
      const amountIn = parseUnits(amount, decimals);
      const slip = Number(slippage);
      const nextBlock = await publicClient.getBlock({ blockNumber });
      const p = await planCurveAtBlock(publicClient, curve as Address, {
        blockNumber, tokenIn, amountIn, recipient: account,
        deadline: nextBlock.timestamp + 20n * 60n,
        slippageBps: slip,
      });
      const plan = await PreparedExactInputSwap.create({
        client: publicClient as any, chainId: 91342, payer: account, quoteTtlMs: 30_000,
        createPlan: async () => ({
          transaction: p.transaction,
          approvalRequirements: p.approvalRequirements,
          quoteBlockNumber: blockNumber,
          quote: {
            model: 'dbc', pool: curve as Address, tokenIn, tokenOut: p.tokenOut, inputAsset: 'erc20', amountIn,
            fillableAmountIn: p.quote.amountIn, remainderAmountIn: p.quote.amountLeft,
            expectedAmountOut: p.quote.amountOut, minimumAmountOut: p.quote.minimumAmountOut,
            feeAmount: p.quote.fee, feeToken: null, priceImpactBps: null, recipient: account,
            details: { snapshotBlock: blockNumber, fill: p.fill, curveState: p.state },
          },
        }),
      });
      const outputDecimals = await publicClient.readContract({ address: p.tokenOut, abi: erc20Abi, functionName: 'decimals' });
      setPrepared({ instance: plan, quote: plan.quote, approvalRequirements: p.approvalRequirements, tokenIn, tokenOut: p.tokenOut, decimals, outputDecimals, blockNumber, fill: p.fill });
      setNotice('Trade quoted and prepared. Review the exact input, output, minimum and approval target before confirming.');
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function confirmTrade() {
    if (!prepared || !walletClient) return;
    setBusy(true);
    try {
      const result = await prepared.instance.execute(walletClient as any, { onStatus: (s: unknown) => setNotice(`Trade status: ${stringify(s)}`) });
      if (result.amountReceived === null) throw new Error('Swap succeeded, but receipt-block output reconciliation was unavailable.');
      setTradeResult({ ...result, tokenIn: prepared.tokenIn, tokenOut: prepared.tokenOut, expected: prepared.quote.expectedAmountOut, minimum: prepared.quote.minimumAmountOut });
      setPrepared(null);
      setNotice('Trade confirmed and output reconciled from the receipt block.');
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function previewMigration() {
    setBusy(true); setMigrationPlan(null); setMigrationResult(null);
    try {
      if (!account || !walletClient) throw new Error('Connect the migration caller wallet.');
      if (chainId !== 91342) throw new Error('Switch to GIWA Sepolia.');
      if (!/^0x[0-9a-fA-F]{40}$/.test(migrationCurve)) throw new Error('Enter a valid curve address.');
      const block = await publicClient.getBlock({ blockTag: 'latest' });
      await verifyAmmoraV4CoreAtBlock(publicClient as any, core, block.number);
      const sdk = new AmmoraV4LaunchCurveClient(publicClient as any, migrationCurve as Address, { launchFactory: core.launchFactory, feePolicy: core.feePolicy });
      const state = await sdk.getStateAtBlock(block.number);
      if (state.status === 3) throw new Error(`Already migrated. Canonical pool: ${state.canonicalPool}`);
      if (state.status !== 2) throw new Error(`Migration requires ReadyToMigrate (2); current status is ${state.status}.`);
      const plan = await sdk.planMigrateAtBlock(block.number);
      await publicClient.call({ account, ...plan.transaction, blockNumber: block.number } as any);
      const gas = await publicClient.estimateGas({ account, ...plan.transaction } as any);
      setMigrationPlan({ curve: migrationCurve, blockNumber: block.number, state, transaction: plan.transaction, gas });
      setNotice('Migration simulated successfully. This is a separate transaction from the final bonding-curve buy.');
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  async function confirmMigration() {
    if (!migrationPlan || !walletClient) return;
    setBusy(true);
    try {
      const hash = await walletClient.sendTransaction({ account: account as Address, ...migrationPlan.transaction });
      setNotice(`Migration submitted: ${hash}. Waiting for confirmation…`);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2 });
      if (receipt.status !== 'success') throw new Error('Migration reverted.');
      const migrated = parseAmmoraV4MigratedReceipt(receipt as any, migrationPlan.curve as Address);
      const sdk = new AmmoraV4LaunchCurveClient(publicClient as any, migrationPlan.curve as Address, { launchFactory: core.launchFactory, feePolicy: core.feePolicy });
      const actual = await sdk.getStateAtBlock(receipt.blockNumber);
      if (actual.status !== 3 || actual.canonicalPool.toLowerCase() !== migrated.canonicalPool.toLowerCase()) throw new Error('Migration event and canonical pool state do not match.');
      setMigrationResult({ hash, blockNumber: receipt.blockNumber, ...migrated });
      setMigrationPlan(null);
      setNotice('Graduation completed. Canonical pool verified from receipt and chain state.');
    } catch (e) { setNotice(showError(e)); }
    finally { setBusy(false); }
  }

  const wrongNetwork = !!account && chainId !== 91342;
  return <div className="shell">
    <header>
      <a className="brand"><b>G</b><span>GIWA<span>PUMP</span><small>POWERED BY AMMORA · SDK 0.4.4</small></span></a>
      <nav aria-label="Main navigation">{['Explore', 'Launch token', 'Trade', 'Graduate', 'How it works'].map(t => <button type="button" key={t} aria-current={tab === t ? 'page' : undefined} className={tab === t ? 'selected' : ''} onClick={() => navigateTo(t)}>{t}</button>)}</nav>
      <div className="wallets"><button className="switch" type="button" onClick={() => { if (!account || !activeProvider) { setNotice('Connect Rabby or MetaMask, then tap GIWA Sepolia to add or switch the network.'); openWalletPicker(); } else if (chainId === 91342) { setNotice('Already connected to GIWA Sepolia · Chain ID 91342.'); } else { switchNetwork(); } }}>{chainId === 91342 ? '● GIWA Sepolia ✓' : '＋ Add / Switch GIWA Sepolia'}</button>{account ? <button className="wallet" onClick={disconnect}>● {short(account)} · Disconnect</button> : <button className="wallet" onClick={openWalletPicker}>Connect wallet ↗</button>}</div>
    </header>
    {showWalletPicker && <div className="wallet-modal-backdrop" onClick={() => setShowWalletPicker(false)}><div className="wallet-modal" onClick={e => e.stopPropagation()}><button className="wallet-modal-close" onClick={() => setShowWalletPicker(false)}>×</button><label>CONNECT TO GIWA PUMP</label><h2>Choose a wallet</h2><p>Select the wallet you want to connect to GIWA Sepolia.</p>{walletChoices.length ? walletChoices.map((choice, i) => <button className="wallet-option" key={`${choice.name}-${i}`} onClick={() => connect(choice.provider)}>{choice.icon ? <img src={choice.icon} alt=""/> : <span className="wallet-option-mark">{choice.name === 'Rabby' ? 'R' : choice.name === 'MetaMask' ? 'M' : 'W'}</span>}<span>{choice.name}<small>Connect wallet</small></span><b>↗</b></button>) : <div className="wallet-empty">No browser wallet detected. Install MetaMask or Rabby, then refresh this page.</div>}<button className="wallet-modal-cancel" onClick={() => setShowWalletPicker(false)}>Cancel</button></div></div>}
    <main id="tab-content">
      <section className="hero"><div><label>● GIWA SEPOLIA · TESTNET</label><h1>Ideas become<br/><em>on-chain markets.</em></h1><p>Create community tokens, trade their bonding curves and graduate successful launches into liquidity pools. Every transaction is simulated and shown before your wallet is asked to sign.</p><button className="primary" onClick={() => navigateTo('Launch token')}>Launch Token ↗</button><small className="chain">CHAIN ID <b>91342</b> · SDK <b>0.4.4</b> · OWNER FEE PREFERENCE <b>1.5%</b></small></div><div className="art"><div className="coin">G<small>GIWA</small></div><aside>NETWORK<br/><b>GIWA TESTNET</b></aside><aside>MARKET ENGINE<br/><b>AMMORA V4</b></aside></div></section>
      <div className="stats"><div>NETWORK<b>GIWA Sepolia</b></div><div>CHAIN ID<b>91,342</b></div><div>SDK VERSION<b>0.4.4 pinned</b></div><div>INDEXED LAUNCHES<b>{loading ? '…' : launches.length}</b></div></div>

      {tab === 'Explore' && <section className="section">
        <div className="heading"><div><label>LIVE FROM AMMORA DATA API</label><h2>Explore launches</h2><p>Token launches indexed on GIWA Sepolia.</p></div><div className="explore-controls"><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search token or symbol…"/><button type="button" className="secondary refresh-button" disabled={loading} onClick={async () => { setLoading(true); try { const api = new AmmoraDataApiClient(DATA_API); const result: any = await api.getLaunches({ chainId: 91_342n }); setLaunches(Array.isArray(result) ? result : result?.launches ?? []); setNotice('Launch list refreshed from Ammora Data API.'); } catch (e) { setNotice(showError(e)); } finally { setLoading(false); } }}>{loading ? 'Refreshing…' : 'Refresh launches ↻'}</button></div></div>
        {loading ? <div className="empty">Loading indexed launches…</div> : filtered.length ? <div className="grid">{filtered.map((x, i) => <article key={String(x.token ?? x.address ?? i)}><div className="tokenicon">{(firstValue(x, ['image','imageUrl','image_url','logo','logoURI','logoUrl']) || x.metadata?.image) ? <img src={String(firstValue(x, ['image','imageUrl','image_url','logo','logoURI','logoUrl']) || x.metadata?.image)} alt={String(x.name ?? 'Token')} /> : String(x.symbol ?? 'G').slice(0, 1)}</div><small className="status">{String(x.status ?? 'INDEXED')}</small><h3>{String(x.name ?? 'Unnamed token')}</h3><label>{String(x.symbol ?? '—')}</label><p>{String(x.token ?? x.address ?? 'Token address unavailable')}</p><footer>GIWA Sepolia <button onClick={() => { setCurve(String(x.curve ?? x.curveAddress ?? '')); setSelectedMarketToken(x); setAmount(''); setPrepared(null); setTradeResult(null); setTab('Trade'); }}>Trade ↗</button></footer></article>)}</div> : <div className="empty">No indexed launches found yet.</div>}
        <div className="leaderboard-wrap">
          <div className="heading"><div><label>GIWA SEPOLIA · LIVE INDEXER</label><h2>Launchpad leaderboard</h2><p>Ranked launchpads and their indexed market activity. Values are shown only when the Data API returns them.</p></div><span className="live-pill">● LIVE DATA</span></div>
          {launchpadsLoading ? <div className="empty">Loading launchpad rankings…</div> : launchpads.length ? <>
            <div className="leader-top">{launchpads.slice(0,3).map((x:any,i:number) => <article key={String(firstValue(x,['id','slug','name','launchpad']) ?? i)}><small>RANK #{i+1}</small><h3>{String(firstValue(x,['name','launchpadName','launchpad','operator','platformName']) ?? 'Launchpad')}</h3><p>{String(firstValue(x,['operator','operatorName','owner']) ?? 'Operator not indexed')}</p><b>{displayVolume(firstValue(x,['totalVolumeWeth','total_volume_weth','totalVolume','volumeWeth','volume']))}</b><span>Total volume</span></article>)}</div>
            <div className="leader-table-scroll"><table className="leader-table"><thead><tr><th>Rank</th><th>Launchpad</th><th>Operator</th><th>Curve volume</th><th>Pool volume</th><th>Total volume</th></tr></thead><tbody>{launchpads.map((x:any,i:number)=><tr key={String(firstValue(x,['id','slug','name','launchpad']) ?? i)}><td>#{Number(firstValue(x,['rank','position']) ?? i+1)}</td><td><b>{String(firstValue(x,['name','launchpadName','launchpad','platformName']) ?? 'Launchpad')}</b></td><td>{String(firstValue(x,['operator','operatorName','owner']) ?? '—')}</td><td>{displayVolume(firstValue(x,['curveVolumeWeth','curve_volume_weth','curveVolume','curve_volume']))}</td><td>{displayVolume(firstValue(x,['poolVolumeWeth','pool_volume_weth','poolVolume','pool_volume']))}</td><td><b>{displayVolume(firstValue(x,['totalVolumeWeth','total_volume_weth','totalVolume','volumeWeth','volume']))}</b></td></tr>)}</tbody></table></div>
          </> : <div className="empty">The live launchpad leaderboard endpoint did not return rankings. We are not showing sample numbers as real volume.</div>}
        </div>
      </section>}
      {tab === 'Launch token' && <section className="section narrow"><label>01 / TOKEN CREATOR STUDIO</label><h2>Create a token launch</h2><p>Choose an enabled immutable Config. Its registered economics, quote asset, fee recipients and graduation rules remain attached to the launch.</p>
        <div className="launch-top-action"><button type="button" className="primary launch-submit" disabled={busy} onClick={() => { if (!account) { setNotice('Connect your wallet first.'); window.scrollTo({ top: 0, behavior: 'smooth' }); } else if (wrongNetwork) { setNotice('Switch to GIWA Sepolia first.'); window.scrollTo({ top: 0, behavior: 'smooth' }); } else if (!configEntry) { setNotice('First create/register a Config, then Load & verify it below to enable token launch.'); const setup = document.getElementById('config-setup') as HTMLDetailsElement | null; if (setup) setup.open = true; setup?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } else { previewLaunch(); } }}>{busy ? 'Preparing…' : 'Launch Token ↗'}</button><span>{configEntry ? 'Config verified · Ready to preview' : 'Visible launch button · Config verification required before transaction preview'}</span></div>
        <div className="token-form">
          <div className="token-image-field">
            <label htmlFor="token-logo">Image <small>optional</small></label>
            <div className="token-image-row">
              <div className="token-image-preview"><img src={tokenImagePreview} alt="Token logo preview"/></div>
              <div className="token-image-pick"><input id="token-logo" type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" onChange={e => handleTokenImage(e.target.files?.[0])}/><small>PNG, JPG, WEBP or SVG · max 100 KB</small><span>{tokenImageName}</span></div>
            </div>
          </div>
          <div className="form-grid">
            <label>Name <small>{tokenName.length}/40</small><input value={tokenName} onChange={e => setTokenName(e.target.value)} placeholder="Name" maxLength={40}/></label>
            <label>Ticker <small>{tokenSymbol.length}/12</small><input value={tokenSymbol} onChange={e => setTokenSymbol(e.target.value.toUpperCase())} placeholder="Ticker" maxLength={12}/></label>
          </div>
          <label className="description-field">Description <small>optional</small><textarea value={tokenDescription} onChange={e => setTokenDescription(e.target.value)} placeholder="What is it, and why hold it?" maxLength={500}/></label>
        </div>
        <details className="config-advanced" id="config-setup">
          <summary>One-time setup · Launch Config (required by GIWA)</summary>
          <div className="preview config-builder">
            <div className="preview-head"><b>Create or select your Config</b><span className="good">GIWA SEPOLIA</span></div>
            <p>This is a one-time on-chain launch policy setup. You do not need to fill it for every token. After registering a Config once, reuse its ID for future launches.</p>
            <button type="button" className="secondary" disabled={busy || !account || wrongNetwork} onClick={refreshTemplates}>{busy ? 'Checking…' : 'Find available Config templates'}</button>
            {templates.length > 0 && <div className="template-list">{templates.map(t => <button type="button" key={t.id} className={templateId === t.id ? 'active' : ''} onClick={() => { setTemplateId(t.id); setTemplateEntry(null); setConfigPlan(null); }}>Config #{t.id} · {t.migrationMode === '0' ? 'Concentrated' : 'Other mode'} · {t.tokenDecimals} decimals</button>)}</div>}
            <div className="form-grid">
              <label>Template Config ID<input value={templateId} onChange={e => { setTemplateId(e.target.value); setTemplateEntry(null); setConfigPlan(null); }} placeholder="Select above or enter an ID"/></label>
              <button type="button" className="secondary align-end" disabled={busy || !account || wrongNetwork} onClick={() => inspectTemplate().catch(e => setNotice(showError(e)))}>Inspect template</button>
              <label>Bonding-curve sale supply<input value={saleSupply} onChange={e => setSaleSupply(e.target.value)} placeholder="e.g. 500000"/></label>
              <label>Graduation quote threshold<input value={quoteThreshold} onChange={e => setQuoteThreshold(e.target.value)} placeholder="e.g. 1"/></label>
            </div>
            {templateEntry && <><p><b>Template #{templateId} inspected</b> · Snapshot block {String(templateEntry.snapshotBlock)} · Quote token {short(templateEntry.config.quoteToken)} · Quote decimals {templateEntry.quoteDecimals}</p><p>Migration mode: {String(templateEntry.config.migrationMode)} · Existing owner: {short(templateEntry.identity.owner)} · Fee recipient: {short(templateEntry.config.partnerRecipient)}</p><button className="text-button" type="button" onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide' : 'Inspect'} inherited Config policy</button>{expanded && <pre>{stringify(templateEntry.config)}</pre>}<button type="button" className="primary" disabled={busy || !account || wrongNetwork} onClick={previewConfigRegistration}>{busy ? 'Preparing…' : 'Preview Config registration'}</button></>}
            {configPlan && <div className="preview"><div className="preview-head"><b>Config registration review</b><span className="good">SIMULATION PASSED</span></div><p>Template: #{configPlan.templateId} · Sale supply raw: {String(configPlan.saleRaw)} · Quote threshold raw: {String(configPlan.quoteRaw)}</p><p>New total supply raw: {String(configPlan.config.totalSupply)} · Migration base threshold raw: {String(configPlan.config.migrationBaseThreshold)}</p><p>Fee recipient: {configPlan.config.partnerRecipient} · Estimated gas: {String(configPlan.gas)}</p><p>Owner fee preference 1.5% is not forced; this Config inherits the template's actual immutable fee policy.</p><button className="primary" disabled={busy} onClick={confirmConfigRegistration}>Confirm Config registration</button><button className="secondary" onClick={() => setConfigPlan(null)}>Cancel</button></div>}
            {configResult && <div className="preview success"><b>Config #{configResult.configId} registered and verified</b><p>Hash: {configResult.configHash}</p><p>Transaction: {configResult.hash}</p></div>}
          </div>
          <div className="form-grid"><label>Registered Config ID<input value={configId} onChange={e => { setConfigId(e.target.value); setConfigEntry(null); setLaunchPlan(null); }} placeholder="e.g. 1"/></label><button className="secondary align-end" disabled={busy} onClick={() => { setBusy(true); loadConfig().catch(e => setNotice(showError(e))).finally(() => setBusy(false)); }}>{busy ? "Verifying…" : "Load & verify Config"}</button></div>
          {configEntry && <div className="preview"><div className="preview-head"><b>Config #{configId} verified</b><span className="good">ENABLED</span></div><p>Snapshot block: {String(configEntry.snapshotBlock)} · Config hash: {short(configEntry.configHash)}</p><p>Token decimals: {configEntry.config.tokenDecimals} · Pool creation fee: {String(configEntry.config.poolCreationFee)} wei</p><button className="text-button" onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide' : 'Inspect'} Config data</button>{expanded && <pre>{stringify(configEntry.config)}</pre>}</div>}
        </details>
        <div className="launch-action">
          <button type="button" className="primary launch-submit" disabled={busy || !configEntry || !account || wrongNetwork} onClick={previewLaunch}>{busy ? 'Preparing launch…' : 'Launch Token ↗'}</button>
          <p>{!account ? 'Connect your wallet first.' : wrongNetwork ? 'Switch to GIWA Sepolia to continue.' : !configEntry ? 'Load & verify your Registered Config ID above to enable launch.' : 'Ready to simulate. Your wallet will only open after you review and confirm the transaction.'}</p>
        </div>
        <div className="notice">Fee preference: <b>{PREFERRED_OWNER_FEE_PERCENT}% owner fee</b>. The actual fee split is read from the selected immutable Config. If that Config does not support the preference, this app will not silently rewrite it; select a verified supported Config/preset or ask the operator to choose another.</div>
        {launchPlan && <div className="preview"><div className="preview-head"><b>Transaction review</b><span className="good">SIMULATION PASSED</span></div><p><b>{launchPlan.tokenName} (${launchPlan.tokenSymbol})</b> · Config #{launchPlan.configId}</p><p>{launchPlan.tokenDescription}</p><div className="review-token-image"><img src={launchPlan.tokenImage} alt="Token image"/></div><p>Factory: {launchContracts.factory}</p><p>Creation fee: {String(launchPlan.nativeFee)} wei · Estimated gas: {String(launchPlan.gas)}</p><p>Snapshot block: {String(launchPlan.blockNumber)}</p><pre>{stringify({to: launchPlan.request.to, value: launchPlan.request.value, data: launchPlan.request.data})}</pre><button className="primary" disabled={busy} onClick={confirmLaunch}>Confirm & open wallet</button><button className="secondary" onClick={() => setLaunchPlan(null)}>Cancel preview</button></div>}
        {launchResult && <div className="preview success"><b>Launch confirmed</b><p>Token: {launchResult.token}</p><p>Bonding curve: {launchResult.curve}</p><p>Transaction: {launchResult.hash}</p><button className="secondary" onClick={() => { setCurve(launchResult.curve); setSelectedMarketToken({ name: launchPlan?.tokenName ?? tokenName, symbol: launchPlan?.tokenSymbol ?? tokenSymbol, token: launchResult.token, curve: launchResult.curve, image: launchPlan?.tokenImage ?? tokenImagePreview }); setAmount(''); setPrepared(null); setTab('Trade'); }}>Open trade screen</button></div>}
      </section>}
      {tab === 'Trade' && <section className="section narrow trade-section"><label>TRADE ON GIWA SEPOLIA</label><h2>Buy or sell tokens</h2><p>Choose an amount, review the quote, then approve and confirm in your wallet. Nothing is sent until you confirm.</p>
        {selectedMarketToken && <div className="trade-token">{(selectedMarketToken.image || selectedMarketToken.metadata?.image || selectedMarketToken.logoURI) ? <img src={String(selectedMarketToken.image || selectedMarketToken.metadata?.image || selectedMarketToken.logoURI)} alt="" /> : <span>{String(selectedMarketToken.symbol ?? 'T').slice(0,1)}</span>}<div><b>{String(selectedMarketToken.name ?? 'Selected token')}</b><small>{String(selectedMarketToken.symbol ?? '')}</small></div></div>}
        {!curve && <div className="notice">Select a token from Explore, then press Trade to begin.</div>}
        <div className="trade-card"><div className="toggle-row"><button className={direction === 'buy' ? 'active' : ''} onClick={() => { setDirection('buy'); setPrepared(null); setTradeResult(null); }}>Buy</button><button className={direction === 'sell' ? 'active' : ''} onClick={() => { setDirection('sell'); setPrepared(null); setTradeResult(null); }}>Sell</button></div>
          <label className="trade-amount-label">{direction === 'buy' ? 'You pay' : 'You sell'}<input value={amount} onChange={e => { setAmount(e.target.value); setPrepared(null); }} placeholder="Enter amount" inputMode="decimal" /></label>
          <p className="trade-hint">{direction === 'buy' ? 'Enter how much quote currency you want to spend.' : 'Enter how many tokens you want to sell.'}</p>
          <button className="primary trade-quote-button" disabled={busy || !account || wrongNetwork || !curve} onClick={previewTrade}>{busy ? 'Checking price…' : 'Preview trade'}</button>
          <details className="trade-advanced"><summary>Advanced settings</summary><label>Bonding curve address<input value={curve} onChange={e => { setCurve(e.target.value); setPrepared(null); }} placeholder="0x…"/></label><label>Slippage tolerance (basis points)<input value={slippage} onChange={e => { setSlippage(e.target.value); setPrepared(null); }} placeholder="50"/></label><small>Default slippage is 0.50% (50 bps). Only change it if you understand the risk.</small></details>
        </div>
        {prepared && <div className="preview trade-review"><div className="preview-head"><b>Review your trade</b><span className="good">SIMULATION PASSED</span></div><div className="trade-review-row"><span>You pay</span><b>{formatUnits(prepared.quote.amountIn, prepared.decimals)} {direction === 'buy' ? 'quote token' : (selectedMarketToken?.symbol ?? 'token')}</b></div><div className="trade-review-row"><span>You receive (estimated)</span><b>{formatUnits(prepared.quote.expectedAmountOut, prepared.outputDecimals)} {direction === 'buy' ? (selectedMarketToken?.symbol ?? 'token') : 'quote token'}</b></div><div className="trade-review-row"><span>Minimum received</span><b>{formatUnits(prepared.quote.minimumAmountOut, prepared.outputDecimals)}</b></div><div className="trade-review-row"><span>Trading fee</span><b>{formatUnits(prepared.quote.feeAmount, prepared.decimals)} input-token units</b></div><p className="trade-hint">The quote is checked again immediately before execution. Your wallet will ask for any required token approval and then the trade signature.</p><details className="trade-advanced"><summary>Technical transaction details</summary><p>Quote block: {String(prepared.blockNumber)} · Fill: {prepared.fill.kind}</p><p>Approval contract: {prepared.approvalRequirements.map((a: any) => a.spender).join(', ')}</p><p>Approval amount (raw): {prepared.approvalRequirements.map((a: any) => String(a.amount)).join(', ')}</p></details><button className="primary" disabled={busy} onClick={confirmTrade}>Confirm trade in wallet</button><button className="secondary" onClick={() => setPrepared(null)}>Cancel trade</button></div>}
        {tradeResult && <div className="preview success"><b>Trade confirmed</b><p>Transaction: {tradeResult.hash}</p><p>Actual received (raw units): {String(tradeResult.amountReceived)}</p><p>Receipt block: {String(tradeResult.receipt.blockNumber)}</p></div>}
      </section>}
      {tab === 'Graduate' && <section className="section narrow"><label>03 / GRADUATION</label><h2>Graduate a completed curve</h2><p>Graduation is a separate transaction after the curve reaches ReadyToMigrate. The app checks the current state and simulates migration before requesting a signature.</p><label>Bonding curve address<input value={migrationCurve} onChange={e => setMigrationCurve(e.target.value)} placeholder="0x…"/></label><button className="primary" disabled={busy || !account || wrongNetwork} onClick={previewMigration}>{busy ? 'Checking…' : 'Preview migration'}</button>
        {migrationPlan && <div className="preview"><div className="preview-head"><b>Migration plan</b><span className="good">SIMULATION PASSED</span></div><p>Curve: {migrationPlan.curve}</p><p>State: ReadyToMigrate · Snapshot block: {String(migrationPlan.blockNumber)}</p><p>Estimated gas: {String(migrationPlan.gas)}</p><pre>{stringify(migrationPlan.transaction)}</pre><button className="primary" onClick={confirmMigration} disabled={busy}>Confirm migration & open wallet</button><button className="secondary" onClick={() => setMigrationPlan(null)}>Cancel</button></div>}
        {migrationResult && <div className="preview success"><b>Graduation confirmed</b><p>Canonical pool: {migrationResult.canonicalPool}</p><p>Transaction: {migrationResult.hash}</p></div>}
      </section>}
      {tab === 'How it works' && <section className="section"><label>THE LAUNCH LIFECYCLE</label><h2>From idea to market</h2><div className="steps">{[['01','Select a Config','Choose an enabled immutable Config and inspect its economics, recipients and fee rules.'],['02','Create a token','Preview factory, Config, native creation fee and gas. The Creator signs from their own wallet.'],['03','Trade the bonding curve','Get a snapshot quote, inspect the fee and exact approval, then confirm the SDK-prepared trade.'],['04','Graduate to liquidity','When the curve is ReadyToMigrate, preview and submit the separate migration transaction. Verify the canonical pool.']].map(s => <article key={s[0]}><label>{s[0]}</label><div><h3>{s[1]}</h3><p>{s[2]}</p></div></article>)}</div><div className="notice">Testnet software only. SDK 0.4.4 is pinned exactly. Never share a seed phrase or private key; signing happens in your connected wallet.</div></section>}
    </main>
    {tab === 'Launch token' && <div className="launch-sticky"><span>{configEntry ? 'Config verified · Ready to preview' : 'Complete Config setup, then launch your token'}</span><button type="button" className="primary" disabled={busy} onClick={() => { if (!account) { setNotice('Connect your wallet first.'); openWalletPicker(); } else if (wrongNetwork) { setNotice('Switch to GIWA Sepolia first.'); switchNetwork(); } else if (!configEntry) { setNotice('Complete Config setup and load your Registered Config ID first.'); document.getElementById('config-setup')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } else { previewLaunch(); } }}>{busy ? 'Preparing…' : configEntry ? 'Launch Token ↗' : 'Continue Config Setup ↓'}</button></div>}
    <div className="toast">{notice}</div>
    <footer className="bottom">GIWA PUMP <span>GIWA Sepolia · Chain 91342</span><span>Community-built interface · Testnet only</span></footer>
  </div>;
}
