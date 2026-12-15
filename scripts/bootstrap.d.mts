export const NICK_FACTORY_ADDRESS: string;
export const DEFAULT_DEPOSIT_ROUTER_SALT: string;

export function parseDotEnv(raw: string): Record<string, string>;
export function normalizePrivateKey(raw: string, label: string): string;
export function checksumAddress(address: string): string;
export function evmAddressFromKey(privHex: string): string;
export function parseD1UuidFromOutput(raw: string, dbName: string): string | null;
export function buildDepositRouterDeployment(
  vaultAddress: string,
  creationBytecodeHex: string,
  saltHex?: string,
): {
  factoryAddress: string;
  salt: string;
  initCode: string;
  predictedAddress: string;
  factoryCalldata: string;
};
export function parseForgeCreateAddress(rawOutput: string): string;
export function rpcCallWithFailover(
  rpcUrls: string | string[],
  method: string,
  params: unknown[],
  fetcher?: typeof fetch,
): Promise<{ result: unknown; rpcUrl: string }>;
export function resolveKeys(
  envVars: Record<string, string | undefined>,
  savedKeys?: Partial<{
    withdrawSignerKey: string;
    relayerEthKey: string;
    apiKey: string;
    webhookSecret: string;
  }>,
): {
  withdrawSignerKey: string;
  withdrawSignerAddress: string;
  relayerEthKey: string;
  relayerEthAddress: string;
  apiKey: string;
  webhookSecret: string;
};
export function parseLaunchArgs(argv: string[]): {
  network: string;
  instance: string;
  domains: string[];
  d1Name: string;
  d1Id: string;
  keysOnly: boolean;
  skipContracts: boolean;
  skipWorker: boolean;
  baseOnly: boolean;
  dryRun: boolean;
};
export function resolveInstanceProfilePath(instanceName: string, rootDir?: string): string;
export function sanitizeInstanceProfile(profile: Record<string, unknown>): {
  version: number;
  instance: string;
  network: string;
  workerName: string;
  domains: string[];
  d1DatabaseName: string;
  d1DatabaseId: string;
  addresses: {
    withdrawSignerAddress: string;
    authorityAddress: string;
    relayerEthAddress: string;
    coldTreasuryAddress: string;
  };
  contracts: {
    vaultAddress: string;
    depositRouterAddress: string;
    depositSweeperInitCodeHash: string;
    cctpRouterAddress: string;
    enabledRails: string[];
  };
  config: {
    baseChainId: string;
    baseRpcUrl: string;
    baseUsdcAddress: string;
    baseExplorerUrl: string;
    cctpTokenMessengerAddress: string;
    cctpMessageTransmitterAddress: string;
    cctpIrisApiUrl: string;
    autoSweepThresholdRaw: string;
    hotFloatMaxRaw: string;
    hotFloatTargetRaw: string;
    webhookUrl: string;
    arbRpcUrl: string;
    opRpcUrl: string;
    polygonRpcUrl: string;
    ethRpcUrl: string;
    avaxRpcUrl: string;
  };
  updatedAt: string;
};
export function buildInstanceDeployEnv(
  profile: Record<string, unknown>,
  overrides?: Record<string, string | undefined>,
): Record<string, string>;
export function patchCloudflareConfig(content: string, updates: Record<string, string>): string;
