export function parseRotateArgs(argv: string[]): {
  instance: string;
  generate: boolean;
  onchainOnly: boolean;
  newAuthority: string;
  vaultUrl: string;
};

export function computeRotationPlan(input: {
  onchainSigner: string;
  onchainAuthority: string;
  newSigner: string;
  explicitNewAuthority?: string;
}): {
  newSigner: string;
  newAuthorityParam: string;
  effectiveAuthorityAfter: string;
  mode: 'explicit' | 'two-wallet-atomic' | 'cold-authority-preserved';
};
