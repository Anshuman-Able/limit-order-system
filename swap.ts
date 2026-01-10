import { Turnkey } from "@turnkey/sdk-server";
import {
    clusterApiUrl,
    Connection,
    LAMPORTS_PER_SOL,
    VersionedTransaction,
} from "@solana/web3.js";
import dotenv from "dotenv";
dotenv.config();

// Common token mints
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// Jupiter API base URL
const JUPITER_API_BASE = "https://api.jup.ag";

interface SwapParams {
    inputMint: string;      // Token mint address to swap FROM
    outputMint: string;     // Token mint address to swap TO
    amount: number;         // Amount in smallest units (lamports for SOL, etc.)
    slippageBps?: number;   // Slippage tolerance in basis points (default: 50 = 0.5%)
}


export async function executeJupiterSwap(params: SwapParams) {
    const { inputMint, outputMint, amount, slippageBps = 50 } = params;

    const jupiterApiKey = process.env.JUPITER_API_KEY;
    if (!jupiterApiKey) {
        console.error("❌ JUPITER_API_KEY is required!");
        console.error("   Get a free API key at: https://portal.jup.ag");
        console.error("   Add it to your .env file: JUPITER_API_KEY=your_key_here");
        return {
            success: false,
            signature: null,
            inputAmount: null,
            outputAmount: null,
            explorerUrl: null,
            error: "JUPITER_API_KEY environment variable is required",
        };
    }

    const turnkeyClient = new Turnkey({
        apiBaseUrl: "https://api.turnkey.com",
        apiPrivateKey: process.env.TURNKEY_DA_PRIVATE_KEY!,
        apiPublicKey: process.env.TURNKEY_DA_PUBLIC_KEY!,
        defaultOrganizationId: process.env.USER_SUB_ORGANIZATION_ID!,
    }).apiClient();

    const walletAddress = "5cqiLR7j48oJTjVNSBkdvE4v3zWbjnA1BFPCiuzFgzAF";

    const headers = {
        "Content-Type": "application/json",
        "x-api-key": jupiterApiKey,
    };

    try {
        const connection = new Connection(clusterApiUrl("mainnet-beta"), "confirmed");

        console.log("🔄 Getting quote from Jupiter...");
        console.log(`   Input: ${inputMint}`);
        console.log(`   Output: ${outputMint}`);
        console.log(`   Amount: ${amount}`);

        const quoteUrl = `${JUPITER_API_BASE}/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}`;
        const quoteResponse = await (
            await fetch(quoteUrl, { headers })
        ).json();

        if (quoteResponse.error || quoteResponse.code) {
            throw new Error(`Quote error: ${quoteResponse.error || quoteResponse.message}`);
        }

        console.log("✅ Quote received:");
        console.log(`   Input Amount: ${quoteResponse.inAmount}`);
        console.log(`   Output Amount: ${quoteResponse.outAmount}`);
        console.log(`   Price Impact: ${quoteResponse.priceImpactPct}%`);

        // 3. Get the swap transaction from Jupiter Swap API
        console.log("🔄 Getting swap transaction...");
        const swapResponse = await (
            await fetch(`${JUPITER_API_BASE}/swap/v1/swap`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    quoteResponse,
                    userPublicKey: walletAddress,
                    wrapAndUnwrapSol: true,
                }),
            })
        ).json();

        if (swapResponse.error || swapResponse.code) {
            throw new Error(`Swap error: ${swapResponse.error || swapResponse.message}`);
        }

        const swapTransaction = swapResponse.swapTransaction;
        
        if (!swapTransaction) {
            throw new Error(`No swap transaction in response: ${JSON.stringify(swapResponse)}`);
        }

        // 4. Deserialize the transaction (Jupiter returns base64-encoded VersionedTransaction)
        const swapTransactionBuf = Buffer.from(swapTransaction, "base64");
        const transaction = VersionedTransaction.deserialize(swapTransactionBuf);

        console.log("✅ Swap transaction received");

        // 5. Serialize the unsigned transaction to hex for Turnkey
        const unsignedTxHex = Buffer.from(transaction.serialize()).toString("hex");

        console.log("🔐 Signing transaction with Turnkey...");

        // 6. Sign the transaction with Turnkey
        const { signedTransaction } = await turnkeyClient.signTransaction({
            signWith: walletAddress,
            type: "TRANSACTION_TYPE_SOLANA",
            unsignedTransaction: unsignedTxHex,
        });

        if (!signedTransaction) {
            throw new Error("Failed to sign transaction with Turnkey");
        }

        console.log("✅ Transaction signed successfully");

        // 7. Convert signed hex back to buffer and execute
        const signedBuffer = Buffer.from(signedTransaction, "hex");

        // 8. Get latest blockhash for confirmation
        const latestBlockHash = await connection.getLatestBlockhash();

        console.log("🚀 Broadcasting transaction...");

        // 9. Send the transaction
        const txid = await connection.sendRawTransaction(signedBuffer, {
            skipPreflight: true,
            maxRetries: 2,
        });

        console.log(`📤 Transaction sent! Signature: ${txid}`);

        // 10. Wait for confirmation
        await connection.confirmTransaction({
            blockhash: latestBlockHash.blockhash,
            lastValidBlockHeight: latestBlockHash.lastValidBlockHeight,
            signature: txid,
        });

        console.log("✅ Transaction confirmed!");
        console.log(`🔗 https://solscan.io/tx/${txid}`);

        return {
            success: true,
            signature: txid,
            inputAmount: quoteResponse.inAmount,
            outputAmount: quoteResponse.outAmount,
            explorerUrl: `https://solscan.io/tx/${txid}`,
            error: null,
        };
    } catch (e: any) {
        console.error("❌ Swap error:", e);
        return {
            success: false,
            signature: null,
            inputAmount: null,
            outputAmount: null,
            explorerUrl: null,
            error: e?.message ?? "Unknown error during swap",
        };
    }
}

// Example: Swap 0.01 SOL to USDC
async function main() {
    const result = await executeJupiterSwap({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: 0.001 * LAMPORTS_PER_SOL, // 0.01 SOL in lamports
        slippageBps: 50, // 0.5% slippage
    });

    console.log("\n📊 Swap Result:", result);
}

main();
