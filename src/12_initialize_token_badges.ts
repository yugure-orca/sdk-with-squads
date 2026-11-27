import { getInitializeTokenBadgeInstruction, getTokenBadgeAddress } from "@orca-so/whirlpools-client";
import { address, createKeyPairFromBytes, createNoopSigner, createSignerFromKeyPair } from "@solana/kit";
import { Connection  } from "@solana/web3.js";
import { buildAndSendTransaction, setRpc } from "@orca-so/tx-sender";
import { getNextTransactionIndex, getVaultPda, createSquadsVaultTransactionInstruction } from "./squads_utils";

import proposerWalletSecret from "../proposer_wallet.json";

const ORCA_WP_OPS_MULTI_SIG_WALLET = address("5J.................");
const ORCA_WP_CONFIG = address("2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ");
const ORCA_WP_CONFIG_EXTENSION = address("777H5H3Tp9U11uRVRzFwM8BinfiakbaLT8vQpeuhvEiH");

const TOKEN_BADGE_MINTS = [
  "mint1_base58",
  "mint2_base58",
  // ...
];

async function main() {
  const rpcUrl = process.env.RPC_ENDPOINT_URL as string;
  const kitRpc = await setRpc(rpcUrl);
  const web3jsConnection = new Connection(rpcUrl, "confirmed");

  const multisigPda = ORCA_WP_OPS_MULTI_SIG_WALLET;
  const vaultIndex = 0;
  const vaultPda = getVaultPda(multisigPda, vaultIndex);
  console.log("multisig pda:", multisigPda);
  console.log("vault pda:", vaultPda);

  const proposerSigner = await createSignerFromKeyPair(await createKeyPairFromBytes(new Uint8Array(proposerWalletSecret)));

  const CHUNK_SIZE = 8;
  // print chunk number
  console.log(`Total token badges to initialize: ${Math.ceil(TOKEN_BADGE_MINTS.length / CHUNK_SIZE)} chunks of up to ${CHUNK_SIZE} badges each.`);

  for (let i = 0; i < TOKEN_BADGE_MINTS.length; i += CHUNK_SIZE) {
    const chunk = TOKEN_BADGE_MINTS.slice(i, i + CHUNK_SIZE);
    const ixList = [];
    for (const badgeMintStr of chunk) {
      const badgeMint = address(badgeMintStr);
      const [tokenBadge] = await getTokenBadgeAddress(ORCA_WP_CONFIG, badgeMint);
      const ix = getInitializeTokenBadgeInstruction({
        whirlpoolsConfig: ORCA_WP_CONFIG,
        whirlpoolsConfigExtension: ORCA_WP_CONFIG_EXTENSION,
        funder: createNoopSigner(vaultPda),
        tokenBadgeAuthority: createNoopSigner(vaultPda),
        tokenMint: badgeMint,
        tokenBadge,
      });
      ixList.push(ix);
    }

    const nextTransactionIndex = await getNextTransactionIndex(web3jsConnection, multisigPda);
    const createTransactionIx = createSquadsVaultTransactionInstruction(
      multisigPda,
      nextTransactionIndex,
      vaultIndex,
      proposerSigner.address,
      ixList,
    );

    const signature = await buildAndSendTransaction([createTransactionIx], proposerSigner);
    //const signature = "dummy_signature_for_testing_only";
    console.info(`Chunk: ${i / CHUNK_SIZE + 1} Transaction sent: ${signature}`);
    // print mints covered in this chunk
    for (const badgeMintStr of chunk) {
      console.log(`- ${badgeMintStr}`);
    }

    // pause (prompt)
    await new Promise((resolve) => {
      console.log("Press Enter to continue to the next chunk...");
      process.stdin.once("data", () => {
        resolve(null);
      });
    });
  }
}

main();
