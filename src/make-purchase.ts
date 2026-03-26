/**
 * Gasless purchase using Kora + Kit client.
 *
 * Uses @solana/kit-client-rpc for RPC management and the Codama-generated
 * let-me-buy client for instruction building. Kora handles fee abstraction
 * so the buyer pays only USDC, zero SOL.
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
import {
  findAssociatedTokenPda,
  getTransferInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { createRecentSignatureConfirmationPromiseFactory } from "@solana/transaction-confirmation";
import { getMakePurchaseInstructionAsync } from "../clients/js/src/generated/index.js";
import dotenv from "dotenv";

dotenv.config();

const USDC_MINT = process.env.USDC_MINT ?? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const KORA_RPC_URL = process.env.KORA_RPC_URL ?? "http://localhost:8080/";
const RPC_URL = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
const WS_URL = process.env.SOLANA_WS_URL ?? "ws://127.0.0.1:8900";
const COMPUTE_UNIT_PRICE = 100_000n as MicroLamports;
const COMPUTE_UNIT_LIMIT = 300_000;

function buildTxMessage(
  feePayer: ReturnType<typeof createNoopSigner>,
  blockhash: string,
  instructions: Instruction[],
) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayerSigner(feePayer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: blockhash as Blockhash, lastValidBlockHeight: 0n },
      tx,
    ),
    (tx) => updateOrAppendSetComputeUnitPriceInstruction(COMPUTE_UNIT_PRICE, tx),
    (tx) => updateOrAppendSetComputeUnitLimitInstruction(COMPUTE_UNIT_LIMIT, tx),
    (tx) => appendTransactionMessageInstructions(instructions, tx),
  );
}

async function main() {
  console.log("\n========================================");
  console.log("  Kora Gasless Purchase — let-me-buy");
  console.log("========================================\n");

  const storeName = process.env.STORE_NAME;
  const productName = process.env.PRODUCT_NAME;
  const tableNumber = Number(process.env.TABLE_NUMBER ?? "1");
  const storeAuthority = process.env.STORE_AUTHORITY;
  if (!storeName || !productName || !storeAuthority) {
    throw new Error("Missing STORE_NAME, PRODUCT_NAME, or STORE_AUTHORITY in .env");
  }

  const secret = process.env.BUYER_KEYPAIR;
  if (!secret) throw new Error("BUYER_KEYPAIR not set in .env");

  // 1. Set up clients
  console.log("[1/5] Setting up clients");
  const buyer = await createKeyPairSignerFromBytes(getBase58Encoder().encode(secret));
  const kora = new KoraClient({ rpcUrl: KORA_RPC_URL });
  const client = createClient({ url: RPC_URL, payer: buyer, rpcSubscriptionsConfig: { url: WS_URL } });

  const { signer_address } = await kora.getPayerSigner();
  const feePayer = createNoopSigner(address(signer_address));
  console.log("  Buyer:", buyer.address);
  console.log("  Kora fee payer:", signer_address);

  // 2. Build the purchase instruction
  console.log("\n[2/5] Building make_purchase instruction");
  console.log("  Store:", storeName, "| Product:", productName, "| Table:", tableNumber);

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
  const estimateTx = buildTxMessage(feePayer, estimateBlockhash.blockhash, [purchaseIx]);
  const estimateWire = getBase64EncodedWireTransaction(
    await partiallySignTransactionMessageWithSigners(estimateTx),
  );

  const feeEstimate = await kora.estimateTransactionFee({
    transaction: estimateWire,
    fee_token: USDC_MINT,
  });
  console.log("  Fee:", feeEstimate.fee_in_token.toString(), "USDC token units");

  // 4. Build the final transaction with payment
  console.log("\n[4/5] Building final transaction");
  const mint = address(USDC_MINT);
  const [sourceAta] = await findAssociatedTokenPda({ mint, owner: buyer.address, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const [destAta] = await findAssociatedTokenPda({ mint, owner: address(feeEstimate.payment_address), tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const paymentIx = getTransferInstruction({
    authority: buyer,
    source: sourceAta,
    destination: destAta,
    amount: feeEstimate.fee_in_token,
  });

  const finalBlockhash = await kora.getBlockhash();
  const finalTx = buildTxMessage(feePayer, finalBlockhash.blockhash, [
    purchaseIx,
    paymentIx,
  ]);
  const finalWire = getBase64EncodedWireTransaction(
    await partiallySignTransactionMessageWithSigners(finalTx),
  );

  // 5. Kora co-signs, then send to Solana via Kit client
  console.log("\n[5/5] Kora co-signing & sending to Solana");
  const { signed_transaction } = await kora.signTransaction({
    transaction: finalWire,
    signer_key: signer_address,
  });

  const signature = await client.rpc
    .sendTransaction(signed_transaction as Base64EncodedWireTransaction, { encoding: "base64" })
    .send();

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
  console.log("  SUCCESS — Purchase confirmed!");
  console.log("========================================");
  console.log("\nSignature:", signature);
  const explorerParams = RPC_URL.includes("127.0.0.1") || RPC_URL.includes("localhost")
    ? `?cluster=custom&customUrl=${encodeURIComponent(RPC_URL)}`
    : "";
  console.log(`Explorer:  https://explorer.solana.com/tx/${signature}${explorerParams}`);
}

main().catch((err) => {
  console.error("\nFailed:", err);
  process.exit(1);
});
