import {
  buildTransaction,
  sendTransaction,
  setJitoTipSetting,
  setPriorityFeeSetting,
  setRpc,
} from "@orca-so/tx-sender";
import { address, Address, getBase58Decoder, SignatureBytes, TransactionPartialSigner } from "@solana/kit";
import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import SolanaApp from "@ledgerhq/hw-app-solana";
import TransportNodeHid from "@ledgerhq/hw-transport-node-hid";
import * as multisig from "@sqds/multisig";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  createSquadsConfigTransactionInstructions,
  createSquadsConfigTransactionWeb3Instructions,
  getNextTransactionIndex,
  getProposalPda,
  getTransactionPda,
} from "./squads_utils";

import multisigPda from "../orca_multisig_pda.json";

const MULTISIG_PDA = address(multisigPda.multisigPda);

// Added as voters (Permission.Vote, mask 2). Edit this list before running.
// The reference transaction also added two Initiate|Execute members (mask 5); those are not included here.
const VOTERS: Address[] = [
    address("..."),
];

// 44/501/0: BIP-44/Solana/1st account
const LEDGER_DERIVATION_PATH = process.env.LEDGER_DERIVATION_PATH ?? "44'/501'/0'";
const PRIORITY_FEE_LAMPORTS = 20_000n;
const JITO_TIP_LAMPORTS = 10_000n;
const PREVIEW_COMPUTE_UNIT_LIMIT = 1_400_000;
const FEE_PROBE_DESTINATION = new PublicKey("DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL");

async function main() {
  if (VOTERS.length === 0) {
    throw new Error("VOTERS is empty");
  }
  const uniqueVoters = new Set(VOTERS);
  if (uniqueVoters.size !== VOTERS.length) {
    throw new Error("VOTERS contains duplicates");
  }

  const rpcUrl = process.env.RPC_ENDPOINT_URL;
  if (!rpcUrl) {
    throw new Error("RPC_ENDPOINT_URL is not set");
  }

  await setRpc(rpcUrl);
  setPriorityFeeSetting({ type: "exact", amountLamports: PRIORITY_FEE_LAMPORTS });
  setJitoTipSetting({ type: "exact", amountLamports: JITO_TIP_LAMPORTS });

  const web3jsConnection = new Connection(rpcUrl, "confirmed");
  const multisigInfo = await multisig.accounts.Multisig.fromAccountAddress(
    web3jsConnection,
    new PublicKey(MULTISIG_PDA),
  );
  const existingMembers = new Set(multisigInfo.members.map((member) => member.key.toBase58()));
  const alreadyMembers = VOTERS.filter((voter) => existingMembers.has(voter));
  if (alreadyMembers.length > 0) {
    throw new Error(`already members, remove them from VOTERS:\n${alreadyMembers.join("\n")}`);
  }

  console.log("Unlock the Ledger, open the Solana app, and enable blind signing.");
  console.log("Close Ledger Live if it is open. It locks the device.");
  console.log("derivation path:", LEDGER_DERIVATION_PATH);

  const transport = await TransportNodeHid.create();
  try {
    const ledger = new SolanaApp(transport);
    const { address: addressBytes } = await ledger.getAddress(LEDGER_DERIVATION_PATH, false);
    const proposer = address(new PublicKey(addressBytes).toBase58());
    const proposerPubkey = new PublicKey(proposer);
    console.log("proposer:", proposer);

    const proposerMember = multisigInfo.members.find((member) => member.key.equals(proposerPubkey));
    if (!proposerMember) {
      throw new Error(`${proposer} is not a member of ${MULTISIG_PDA}. Try another LEDGER_DERIVATION_PATH.`);
    }
    if (!multisig.types.Permissions.has(proposerMember.permissions, multisig.types.Permission.Initiate)) {
      throw new Error(`${proposer} does not have Initiate permission (mask ${proposerMember.permissions.mask})`);
    }

    const nextTransactionIndex = await getNextTransactionIndex(web3jsConnection, MULTISIG_PDA);
    const transactionPda = getTransactionPda(MULTISIG_PDA, nextTransactionIndex);
    const proposalPda = getProposalPda(MULTISIG_PDA, nextTransactionIndex);
    const actions: multisig.types.ConfigAction[] = VOTERS.map((voter) => ({
      __kind: "AddMember",
      newMember: {
        key: new PublicKey(voter),
        permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Vote]),
      },
    }));
    const web3Instructions = createSquadsConfigTransactionWeb3Instructions(
      MULTISIG_PDA,
      nextTransactionIndex,
      proposer,
      actions,
      proposer,
    );
    await preflight(web3jsConnection, proposerPubkey, web3Instructions);

    const balance = await web3jsConnection.getBalance(proposerPubkey);
    console.log("multisig pda:", MULTISIG_PDA);
    console.log("threshold:", multisigInfo.threshold);
    console.log("time lock seconds:", multisigInfo.timeLock);
    console.log("transaction index:", nextTransactionIndex);
    console.log("transaction pda:", transactionPda);
    console.log("proposal pda:", proposalPda);
    console.log("proposer balance lamports:", balance);
    console.log("priority fee lamports:", PRIORITY_FEE_LAMPORTS.toString());
    console.log("jito tip lamports:", JITO_TIP_LAMPORTS.toString());
    console.log("rent payer: proposer");
    console.log("voters:");
    for (const voter of VOTERS) {
      console.log(`- ${voter}`);
    }

    const instructions = createSquadsConfigTransactionInstructions(
      MULTISIG_PDA,
      nextTransactionIndex,
      proposer,
      actions,
      proposer,
    );
    const previewBase58 = await buildPreviewTransactionBase58(web3jsConnection, proposerPubkey, web3Instructions);
    console.log("transaction base58:");
    console.log(previewBase58);

    const accepted = await askYes("Sign with Ledger and send this proposal? [y/N] ");
    if (!accepted) {
      console.log("cancelled");
      return;
    }

    const proposerSigner = createLedgerSigner(proposer, ledger, LEDGER_DERIVATION_PATH);
    const transaction = await buildTransaction(instructions, proposerSigner);

    console.info("skips sending transaction");
    /*
    const signature = await sendTransaction(transaction);
    console.info(`Transaction sent: ${signature}`);
    */
  } finally {
    await transport.close();
  }
}

function createLedgerSigner(
  proposer: Address,
  ledger: SolanaApp,
  derivationPath: string,
): TransactionPartialSigner {
  return {
    address: proposer,
    async signTransactions(transactions) {
      const signatures = [];
      for (const transaction of transactions) {
        console.log("Confirm the transaction on the Ledger device.");
        const { signature } = await ledger.signTransaction(derivationPath, Buffer.from(transaction.messageBytes));
        if (signature.length !== 64) {
          throw new Error(`Ledger returned a ${signature.length}-byte signature`);
        }
        signatures.push({
          [proposer]: Uint8Array.from(signature) as SignatureBytes,
        });
      }
      return signatures;
    },
  };
}

async function buildPreviewTransactionBase58(
  connection: Connection,
  proposer: PublicKey,
  squadsInstructions: TransactionInstruction[],
): Promise<string> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({
    payerKey: proposer,
    recentBlockhash: blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: PREVIEW_COMPUTE_UNIT_LIMIT }),
      ...squadsInstructions,
    ],
  }).compileToV0Message();
  return getBase58Decoder().decode(new VersionedTransaction(message).serialize());
}

async function preflight(
  connection: Connection,
  proposer: PublicKey,
  squadsInstructions: ReturnType<typeof createSquadsConfigTransactionWeb3Instructions>,
) {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const probe = new TransactionMessage({
    payerKey: proposer,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({
        fromPubkey: proposer,
        toPubkey: FEE_PROBE_DESTINATION,
        lamports: Number(PRIORITY_FEE_LAMPORTS + JITO_TIP_LAMPORTS),
      }),
      ...squadsInstructions,
    ],
  }).compileToV0Message();
  if (probe.serialize().length > 1000) {
    throw new Error("transaction is too large; split VOTERS into smaller batches");
  }

  const simulation = await connection.simulateTransaction(new VersionedTransaction(probe), {
    sigVerify: false,
    replaceRecentBlockhash: true,
  });
  if (simulation.value.err) {
    const logs = simulation.value.logs?.join("\n") ?? "";
    throw new Error(`preflight failed: ${JSON.stringify(simulation.value.err)}\n${logs}`);
  }
}

async function askYes(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(prompt);
    return answer.trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

main();
