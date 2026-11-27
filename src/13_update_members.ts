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

// proposer = Initiate, voter = Vote, executor = Execute.
const MEMBERS_TO_ADD: AddedMember[] = [
  // { address: address("..."), proposer: false, voter: true, executor: false },
];

const MEMBERS_TO_REMOVE: Address[] = [
  address(""),
  // address("..."),
];

// 44/501/0: BIP-44/Solana/1st account
const LEDGER_DERIVATION_PATH = process.env.LEDGER_DERIVATION_PATH ?? "44'/501'/0'";
const PRIORITY_FEE_LAMPORTS = 20_000n;
const JITO_TIP_LAMPORTS = 10_000n;
const PREVIEW_COMPUTE_UNIT_LIMIT = 1_400_000;
const FEE_PROBE_DESTINATION = new PublicKey("DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL");

type AddedMember = {
  address: Address;
  proposer: boolean;
  voter: boolean;
  executor: boolean;
};

async function main() {
  if (MEMBERS_TO_ADD.length === 0 && MEMBERS_TO_REMOVE.length === 0) {
    throw new Error("MEMBERS_TO_ADD and MEMBERS_TO_REMOVE are empty");
  }
  const addAddresses = MEMBERS_TO_ADD.map((member) => member.address);
  const allAddresses = [...addAddresses, ...MEMBERS_TO_REMOVE];
  if (new Set(allAddresses).size !== allAddresses.length) {
    throw new Error("a member address is listed more than once");
  }
  for (const member of MEMBERS_TO_ADD) {
    if (!member.proposer && !member.voter && !member.executor) {
      throw new Error(`${member.address} has no permissions`);
    }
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
  const alreadyMembers = addAddresses.filter((member) => existingMembers.has(member));
  if (alreadyMembers.length > 0) {
    throw new Error(`already members, remove them from MEMBERS_TO_ADD:\n${alreadyMembers.join("\n")}`);
  }
  const missingMembers = MEMBERS_TO_REMOVE.filter((member) => !existingMembers.has(member));
  if (missingMembers.length > 0) {
    throw new Error(`not members, remove them from MEMBERS_TO_REMOVE:\n${missingMembers.join("\n")}`);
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
    const actions: multisig.types.ConfigAction[] = [
      ...MEMBERS_TO_REMOVE.map((member): multisig.types.ConfigAction => ({
        __kind: "RemoveMember",
        oldMember: new PublicKey(member),
      })),
      ...MEMBERS_TO_ADD.map((member): multisig.types.ConfigAction => ({
        __kind: "AddMember",
        newMember: {
          key: new PublicKey(member.address),
          permissions: memberPermissions(member),
        },
      })),
    ];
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
    console.log("members to add:");
    for (const member of MEMBERS_TO_ADD) {
      console.log(`- ${member.address} ${permissionLabels(member)} (mask ${memberPermissions(member).mask})`);
    }
    console.log("members to remove:");
    for (const member of MEMBERS_TO_REMOVE) {
      console.log(`- ${member}`);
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

function memberPermissions(member: AddedMember): multisig.types.Permissions {
  const permissions: multisig.types.Permission[] = [];
  if (member.proposer) permissions.push(multisig.types.Permission.Initiate);
  if (member.voter) permissions.push(multisig.types.Permission.Vote);
  if (member.executor) permissions.push(multisig.types.Permission.Execute);
  return multisig.types.Permissions.fromPermissions(permissions);
}

function permissionLabels(member: AddedMember): string {
  const labels = [
    member.proposer ? "proposer" : "",
    member.voter ? "voter" : "",
    member.executor ? "executor" : "",
  ].filter((label) => label.length > 0);
  return labels.join(",");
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
    throw new Error("transaction is too large; split the member lists into smaller batches");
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
