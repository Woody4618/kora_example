/**
 * Gasless purchase using signAndSendTransaction (one-step, fire-and-forget).
 *
 * Kora co-signs AND broadcasts the transaction in a single RPC call.
 * Simpler, but does not return a transaction signature for confirmation.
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
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
} from "@solana/kit";
import {
  updateOrAppendSetComputeUnitLimitInstruction,
  updateOrAppendSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import {
  findAssociatedTokenPda,
  getTransferInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { getMakePurchaseInstructionAsync } from "../clients/js/src/generated/index.js";
import dotenv from "dotenv";

dotenv.config();

const USDC_MINT = process.env.USDC_MINT ?? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const KORA_RPC_URL = process.env.KORA_RPC_URL ?? "http://localhost:8080/";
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
  console.log("  Kora Gasless Purchase (fire-and-forget)");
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
  console.log("[1/4] Setting up clients");
  const buyer = await createKeyPairSignerFromBytes(getBase58Encoder().encode(secret));
  const kora = new KoraClient({ rpcUrl: KORA_RPC_URL });
  const { signer_address } = await kora.getPayerSigner();
  const feePayer = createNoopSigner(address(signer_address));
  console.log("  Buyer:", buyer.address);
  console.log("  Kora fee payer:", signer_address);

  // 2. Build the purchase instruction + estimate fee
  console.log("\n[2/4] Building instruction & estimating fee");
  console.log("  Store:", storeName, "| Product:", productName);

  const purchaseIx = await getMakePurchaseInstructionAsync({
    signer: buyer,
    authority: address(storeAuthority),
    mint: address(USDC_MINT),
    storeName,
    productName,
    tableNumber,
  });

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

  // 3. Build final transaction with payment
  console.log("\n[3/4] Building final transaction");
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

  // 4. Kora co-signs and sends in one step
  console.log("\n[4/4] Sending to Kora for co-signing & broadcast");
  const result = await kora.signAndSendTransaction({ transaction: finalWire });

  console.log("\n========================================");
  console.log("  SUCCESS — Purchase sent!");
  console.log("========================================");
  console.log("\nSigner:", result.signer_pubkey);
  console.log("Note: signAndSendTransaction does not return the tx signature.");
  console.log("Use 'pnpm run purchase' for confirmation + explorer link.");
}

main().catch((err) => {
  console.error("\nFailed:", err);
  process.exit(1);
});
