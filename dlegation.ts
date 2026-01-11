import { Turnkey } from "@turnkey/sdk-server";
import {
    clusterApiUrl,
    Connection,
    LAMPORTS_PER_SOL,
    PublicKey,
    SystemProgram,
    Transaction,
    TransactionInstruction,
} from "@solana/web3.js";
import dotenv from "dotenv";
dotenv.config();

/**
 * Execute a real Solana transaction on devnet.
 * @param rpcUrl  Solana RPC URL (defaults to devnet)
 */
export async function executeSolanaTransaction(
    rpcUrl: string = "https://api.devnet.solana.com",
) {
    const turnkeyClient = new Turnkey({
        apiBaseUrl: "https://api.turnkey.com",
        apiPrivateKey: process.env.TURNKEY_DA_PRIVATE_KEY!,
        apiPublicKey: process.env.TURNKEY_DA_PUBLIC_KEY!,
        defaultOrganizationId: process.env.USER_SUB_ORGANIZATION_ID!,
    }).apiClient();

    try {
        // 1. Connect to Solana devnet
        const connection = new Connection(clusterApiUrl("mainnet-beta"), "confirmed");

        // 2. Define the sender (your Turnkey wallet) and recipient
        const fromPubkey = new PublicKey("75gU21fLSWrPR8gCUNoMCQumzS4apjprVDbJA4qdFVdq");
        // Using a valid devnet recipient address (you can replace this with your own)
        const toPubkey = new PublicKey("CoT1WZszUCDLQJYbT2CPrM13W4C1oPqGY5CtbuZ5zsNq");
        
        // 3. Get a FRESH blockhash from the network
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
        
        console.log("Fresh blockhash obtained:", blockhash);

        // 4. Create a new transaction with the fresh blockhash
        const transaction = new Transaction({
            feePayer: fromPubkey,
            blockhash: blockhash,
            lastValidBlockHeight: lastValidBlockHeight,
        });

        // 5. Add a transfer instruction (sending 0.001 SOL = 1,000,000 lamports)
        transaction.add(
            SystemProgram.transfer({
                fromPubkey: fromPubkey,
                toPubkey: toPubkey,
                lamports: 0.015*LAMPORTS_PER_SOL, // 0.001 SOL
            })
        );

        // 6. Serialize the unsigned transaction to hex
        // We need to serialize with requireAllSignatures: false since we haven't signed yet
        const unsignedTxBuffer = transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
        const unsignedTxHex = unsignedTxBuffer.toString("hex");

        console.log("Unsigned transaction hex:", unsignedTxHex);

        // 7. Sign the transaction with Turnkey (policy check happens here)
        const { signedTransaction } = await turnkeyClient.signTransaction({
            signWith: fromPubkey.toBase58(),
            type: "TRANSACTION_TYPE_SOLANA",
            unsignedTransaction: unsignedTxHex,
        });

        if (!signedTransaction) {
            throw new Error("Failed to sign transaction with Turnkey");
        }

        console.log("Transaction signed successfully");

        // 8. Convert signed hex back to buffer
        const signedBuffer = Buffer.from(signedTransaction, "hex");

        // 9. Broadcast the transaction to the network
        const signature = await connection.sendRawTransaction(signedBuffer, {
            skipPreflight: false,
            preflightCommitment: "confirmed",
        });

        console.log("Transaction sent! Signature:", signature);

        // 10. Wait for confirmation
        const confirmation = await connection.confirmTransaction(
            {
                signature,
                blockhash,
                lastValidBlockHeight,
            },
            "confirmed",
        );

        console.log("Transaction confirmed!", confirmation);

        return {
            success: true,
            signature,
            confirmation,
            explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
            error: null,
        };
    } catch (e: any) {
        console.error("Transaction error:", e);
        return {
            success: false,
            signature: null,
            confirmation: null,
            explorerUrl: null,
            error: e?.message ?? "Unknown error during transaction execution",
        };
    }
}

executeSolanaTransaction();