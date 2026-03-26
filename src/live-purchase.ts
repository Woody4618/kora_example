/**
 * Live gasless purchase on mainnet using the Railway-deployed Kora instance.
 *
 * The buyer pays zero SOL — Kora covers the transaction fee and the buyer
 * reimburses in USDC via an embedded token transfer instruction.
 *
 * Usage:
 *   BUYER_KEYPAIR=<base58-secret> pnpm run purchase:live
 */
import { KoraClient } from "@solana/kora";
import {
  createKeyPairSignerFromBytes,
  getBase58Encoder,
  createNoopSigner,
  address,
  getBase64EncodedWireTransaction,
  partiallySignTransactionMessageWithSigners,
  Blockhash,
  MicroLamports,
  Instruction,
  Base64EncodedWireTransaction,
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
} from "@solana/kit";
import { createClient } from "@solana/kit-client-rpc";
import {
  updateOrAppendSetComputeUnitLimitInstruction,
  updateOrAppendSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import { createRecentSignatureConfirmationPromiseFactory } from "@solana/transaction-confirmation";
import { getMakePurchaseInstructionAsync } from "../clients/js/src/generated/index.js";
import dotenv from "dotenv";

dotenv.config({ path: ".env.live" });

const KORA_RPC_URL = "https://kora-example-1-production.up.railway.app/";
const SOLANA_RPC_URL =
  process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const SOLANA_WS_URL =
  process.env.SOLANA_WS_URL ?? "wss://api.mainnet-beta.solana.com";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const COMPUTE_UNIT_PRICE = 100_000n as MicroLamports;
const COMPUTE_UNIT_LIMIT = 300_000;

function stripSignerMeta(ix: Instruction): Instruction {
  if (!ix.accounts) return ix;
  return {
    ...ix,
    accounts: ix.accounts.map((meta) => ({
      address: meta.address,
      role: meta.role,
    })),
  };
}

function buildTxMessage(
  feePayer: ReturnType<typeof createNoopSigner>,
  blockhash: string,
  instructions: Instruction[],
) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayerSigner(feePayer, tx),
    (tx) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash as Blockhash, lastValidBlockHeight: 0n },
        tx,
      ),
    (tx) =>
      updateOrAppendSetComputeUnitPriceInstruction(COMPUTE_UNIT_PRICE, tx),
    (tx) =>
      updateOrAppendSetComputeUnitLimitInstruction(COMPUTE_UNIT_LIMIT, tx),
    (tx) => appendTransactionMessageInstructions(instructions, tx),
  );
}

async function main() {
  console.log("\n========================================");
  console.log("  Live Gasless Purchase — let-me-buy");
  console.log("  Kora: Railway   |   Network: Mainnet");
  console.log("========================================\n");

  const secret = process.env.BUYER_KEYPAIR;
  if (!secret) throw new Error("BUYER_KEYPAIR not set");

  const storeName = process.env.STORE_NAME;
  const productName = process.env.PRODUCT_NAME;
  const tableNumber = Number(process.env.TABLE_NUMBER ?? "1");
  const storeAuthority = process.env.STORE_AUTHORITY;
  if (!storeName || !productName || !storeAuthority) {
    throw new Error("Missing STORE_NAME, PRODUCT_NAME, or STORE_AUTHORITY");
  }

  // 1. Set up clients
  console.log("[1/5] Setting up clients");
  const buyer = await createKeyPairSignerFromBytes(
    getBase58Encoder().encode(secret),
  );
  const kora = new KoraClient({ rpcUrl: KORA_RPC_URL });
  const client = createClient({
    url: SOLANA_RPC_URL,
    payer: buyer,
    rpcSubscriptionsConfig: { url: SOLANA_WS_URL },
  });

  const { signer_address } = await kora.getPayerSigner();
  const feePayer = createNoopSigner(address(signer_address));
  console.log("  Buyer:", buyer.address);
  console.log("  Kora fee payer:", signer_address);

  // 2. Build the purchase instruction
  console.log("\n[2/5] Building make_purchase instruction");
  console.log(
    "  Store:",
    storeName,
    "| Product:",
    productName,
    "| Table:",
    tableNumber,
  );

  const purchaseIx = await getMakePurchaseInstructionAsync({
    signer: buyer,
    authority: address(storeAuthority),
    mint: address(USDC_MINT),
    storeName,
    productName,
    tableNumber,
  });

  // 3. Estimate the fee in USDC
  console.log("\n[3/5] Estimating Kora fee in USDC");
  const estimateBlockhash = await kora.getBlockhash();
  const estimateWire = getBase64EncodedWireTransaction(
    await partiallySignTransactionMessageWithSigners(
      buildTxMessage(feePayer, estimateBlockhash.blockhash, [purchaseIx]),
    ),
  );

  const paymentInfo = await kora.getPaymentInstruction({
    transaction: estimateWire,
    fee_token: USDC_MINT,
    source_wallet: buyer.address,
  });
  console.log(
    "  Fee:",
    paymentInfo.payment_amount.toString(),
    "USDC token units",
  );

  // 4. Build the final transaction with payment
  console.log("\n[4/5] Building final transaction");
  const finalBlockhash = await kora.getBlockhash();
  const finalWire = getBase64EncodedWireTransaction(
    await partiallySignTransactionMessageWithSigners(
      buildTxMessage(feePayer, finalBlockhash.blockhash, [
        purchaseIx,
        (paymentInfo.payment_instruction),
      ]),
    ),
  );

  // 5. Kora co-signs, then send via Kit client
  console.log("\n[5/5] Kora co-signing & sending to Solana");
  const { signed_transaction } = await kora.signTransaction({
    transaction: finalWire,
    signer_key: signer_address,
  });

  const signature = await client.rpc
    .sendTransaction(signed_transaction as Base64EncodedWireTransaction, {
      encoding: "base64",
    })
    .send();

  console.log("  Confirming...");
  const confirmTransaction = createRecentSignatureConfirmationPromiseFactory({
    rpc: client.rpc,
    rpcSubscriptions: client.rpcSubscriptions,
  });
  await confirmTransaction({
    commitment: "confirmed",
    signature,
    abortSignal: AbortSignal.timeout(60_000),
  });

  console.log("\n========================================");
  console.log("  Purchase confirmed on mainnet!");
  console.log("========================================\n");
  console.log("Signature:", signature);
  console.log(`Explorer:  https://explorer.solana.com/tx/${signature}`);
}

main().catch((err) => {
  console.error("\nFailed:", err);
  process.exit(1);
});
