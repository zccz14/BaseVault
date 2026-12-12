export function parseDotEnv(raw: string): Record<string, string>;
export function normalizePrivateKey(raw: string, label: string): string;
export function evmAddressFromKey(privHex: string): string;
export function parseD1UuidFromOutput(raw: string, dbName: string): string | null;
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
export function patchCloudflareConfig(content: string, updates: Record<string, string>): string;
