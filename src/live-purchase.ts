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
  createSolanaRpc,
  createSolanaRpcSubscriptions,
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
import {
  updateOrAppendSetComputeUnitLimitInstruction,
  updateOrAppendSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import { createRecentSignatureConfirmationPromiseFactory } from "@solana/transaction-confirmation";
import { getMakePurchaseInstructionAsync } from "../clients/js/src/generated/index.js";
import dotenv from "dotenv";

dotenv.config({ path: ".env.live" });

const KORA_RPC_URL = "https://kora-example-1-production.up.railway.app/";
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const SOLANA_WS_URL = process.env.SOLANA_WS_URL ?? "wss://api.mainnet-beta.solana.com";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const CONFIG = {
  computeUnitLimit: 300_000,
  computeUnitPrice: 100_000n as MicroLamports,
};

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

  const buyer = await createKeyPairSignerFromBytes(
    getBase58Encoder().encode(secret),
  );

  console.log("[1/6] Connecting to Kora:", KORA_RPC_URL);
  const kora = new KoraClient({ rpcUrl: KORA_RPC_URL });
  const { signer_address } = await kora.getPayerSigner();
  console.log("  Buyer:", buyer.address);
  console.log("  Kora fee payer:", signer_address);

  console.log("\n[2/6] Building make_purchase instruction");
  console.log("  Store:", storeName, "| Product:", productName, "| Table:", tableNumber);

  const mint = address(USDC_MINT);
  const purchaseIx = await getMakePurchaseInstructionAsync({
    signer: buyer,
    authority: address(storeAuthority),
    mint,
    storeName,
    productName,
    tableNumber,
  });

  console.log("\n[3/6] Estimating fee");
  const noopSigner = createNoopSigner(address(signer_address));
  const estimateBlockhash = await kora.getBlockhash();

  const estimateTx = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayerSigner(noopSigner, tx),
    (tx) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: estimateBlockhash.blockhash as Blockhash, lastValidBlockHeight: 0n },
        tx,
      ),
    (tx) => updateOrAppendSetComputeUnitPriceInstruction(CONFIG.computeUnitPrice, tx),
    (tx) => updateOrAppendSetComputeUnitLimitInstruction(CONFIG.computeUnitLimit, tx),
    (tx) => appendTransactionMessageInstructions([purchaseIx], tx),
  );

  const signedEstimate = await partiallySignTransactionMessageWithSigners(estimateTx);
  const estimateWire = getBase64EncodedWireTransaction(signedEstimate);

  const paymentInfo = await kora.getPaymentInstruction({
    transaction: estimateWire,
    fee_token: USDC_MINT,
    source_wallet: buyer.address,
  });
  console.log("  Fee:", paymentInfo.payment_amount.toString(), "USDC token units");

  console.log("\n[4/6] Building final transaction");
  const finalBlockhash = await kora.getBlockhash();

  const finalTx = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayerSigner(noopSigner, tx),
    (tx) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: finalBlockhash.blockhash as Blockhash, lastValidBlockHeight: 0n },
        tx,
      ),
    (tx) => updateOrAppendSetComputeUnitPriceInstruction(CONFIG.computeUnitPrice, tx),
    (tx) => updateOrAppendSetComputeUnitLimitInstruction(CONFIG.computeUnitLimit, tx),
    (tx) =>
      appendTransactionMessageInstructions(
        [purchaseIx, stripSignerMeta(paymentInfo.payment_instruction)],
        tx,
      ),
  );

  const signedTx = await partiallySignTransactionMessageWithSigners(finalTx);
  const finalWire = getBase64EncodedWireTransaction(signedTx);

  console.log("\n[5/6] Kora co-signing & sending to Solana");
  const { signed_transaction } = await kora.signTransaction({
    transaction: finalWire,
    signer_key: signer_address,
  });

  const rpc = createSolanaRpc(SOLANA_RPC_URL);
  const rpcSubscriptions = createSolanaRpcSubscriptions(SOLANA_WS_URL);

  const signature = await rpc
    .sendTransaction(signed_transaction as Base64EncodedWireTransaction, {
      encoding: "base64",
    })
    .send();

  console.log("\n[6/6] Confirming...");
  const confirmTransaction = createRecentSignatureConfirmationPromiseFactory({
    rpc,
    rpcSubscriptions,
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
