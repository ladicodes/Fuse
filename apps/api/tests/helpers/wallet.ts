import { getAddressFromPublicKey } from "@solana/addresses";
import { getBase58Decoder } from "@solana/codecs-strings";
import { generateKeyPair, signBytes } from "@solana/keys";

const base58 = getBase58Decoder();

/**
 * A real Ed25519 keypair (WebCrypto) standing in for a user's wallet or an agent's delegated
 * signer. Signatures are genuine; nothing about verification is mocked.
 */
export interface TestWallet {
  address: string;
  signMessage(message: string): Promise<string>;
}

export async function createTestWallet(): Promise<TestWallet> {
  const keyPair = await generateKeyPair();
  const address = await getAddressFromPublicKey(keyPair.publicKey);
  return {
    address,
    signMessage: async (message) => base58.decode(await signBytes(keyPair.privateKey, new TextEncoder().encode(message))),
  };
}
