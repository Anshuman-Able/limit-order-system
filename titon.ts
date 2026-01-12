import WebSocket from 'ws';
import { encode, decode } from '@msgpack/msgpack';
import bs58 from 'bs58';

const API_TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImUzOWE2NzI4LTBiNDQtNGZlOC04NmM2LTBjNzYzZTU4YmNjMyJ9.eyJpYXQiOjE3NjYxNTYxOTMsImV4cCI6MTc5NzY5MjE5MywiYXVkIjoiYXBpLnRpdGFuLmFnIiwiaXNzIjoidGl0YW5fZGVtbyIsInN1YiI6ImFwaTpib2JhX2RlbW8ifQ.Tpa6kgryamox85AwB5W-R5WUW2gPRAfKqqyhRNGICcU';
const WS_ENDPOINT = 'wss://us1.api.demo.titan.exchange/api/v1/ws';

// Common Solana token mints (add your tokens here)
const TOKENS: Record<string, string> = {
  SOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
};

// Token decimals for price calculation
const TOKEN_DECIMALS: Record<string, number> = {
  SOL: 9,
  USDC: 6,
  USDT: 6,
  BONK: 5,
  JUP: 6,
  WIF: 6,
};

// Convert base58 pubkey to bytes for MessagePack
function pubkeyToBytes(base58Key: string): Uint8Array {
  return bs58.decode(base58Key);
}

let requestId = 0;

const ws = new WebSocket(
  WS_ENDPOINT,
  ['v1.api.titan.ag', 'v1.msgpack.api.titan.ag'],
  {
    headers: {
      'Authorization': `Bearer ${API_TOKEN}`
    }
  }
);

ws.on('open', () => {
  console.log('Connected to Titan API\n');

  // Example 1: Get server info
  getInfo();

  // Example 2: Get token prices in USDC
  setTimeout(() => {
    getTokenPriceUSDC('SOL');   // Get SOL price
    getTokenPriceUSDC('BONK');  // Get BONK price
    getTokenPriceUSDC('JUP');   // Get JUP price
  }, 1000);

  // Example 3: Get price for custom token by mint address
  // setTimeout(() => getSwapPrice('YOUR_TOKEN_MINT', TOKENS.USDC, amount), 2000);

  // Example 4: Swap quote stream (not supported on demo endpoint)
  // setTimeout(() => startSwapQuoteStream(TOKENS.SOL, TOKENS.USDC, 1_000_000_000), 2000);
});

// Get server info and settings
function getInfo() {
  const request = {
    id: ++requestId,
    data: { GetInfo: {} }
  };
  console.log(`[${requestId}] Sending GetInfo...`);
  ws.send(encode(request));
}

// Track pending requests for better output
const pendingRequests: Map<number, { inputSymbol: string; inputAmount: number; inputDecimals: number }> = new Map();

// Get current swap price for a token pair
function getSwapPrice(inputMint: string, outputMint: string, amount: number, symbol?: string) {
  const reqId = ++requestId;
  const decimals = symbol ? (TOKEN_DECIMALS[symbol] || 9) : 9;
  pendingRequests.set(reqId, {
    inputSymbol: symbol || inputMint.slice(0, 8),
    inputAmount: amount,
    inputDecimals: decimals
  });

  const request = {
    id: reqId,
    data: {
      GetSwapPrice: {
        inputMint: pubkeyToBytes(inputMint),
        outputMint: pubkeyToBytes(outputMint),
        amount: amount
      }
    }
  };
  console.log(`[${reqId}] Getting ${symbol || 'token'} price...`);
  ws.send(encode(request));
}

// Get token price in USDC (convenience function)
function getTokenPriceUSDC(tokenSymbolOrMint: string, amount?: number) {
  const mint = TOKENS[tokenSymbolOrMint] || tokenSymbolOrMint;
  const decimals = TOKEN_DECIMALS[tokenSymbolOrMint] || 9;
  const rawAmount = amount || Math.pow(10, decimals); // Default: 1 token
  getSwapPrice(mint, TOKENS.USDC, rawAmount, tokenSymbolOrMint);
}

// Start a continuous swap quote stream
function startSwapQuoteStream(
  inputMint: string,
  outputMint: string,
  amount: number,
  userPublicKey?: string
) {
  const request = {
    id: ++requestId,
    data: {
      NewSwapQuoteStream: {
        swap: {
          inputMint: pubkeyToBytes(inputMint),
          outputMint: pubkeyToBytes(outputMint),
          amount: amount,
          swapMode: 'ExactIn',
          slippageBps: 100  // 1% slippage
        },
        transaction: userPublicKey ? {
          userPublicKey: pubkeyToBytes(userPublicKey),
          createOutputTokenAccount: true
        } : undefined,
        update: {
          intervalMs: 1000,  // Update every 1 second
          numQuotes: 1
        }
      }
    }
  };
  console.log(`[${requestId}] Starting swap quote stream...`);
  ws.send(encode(request));
}

// Stop a quote stream
function stopStream(streamId: number) {
  const request = {
    id: ++requestId,
    data: {
      StopStream: { streamId }
    }
  };
  ws.send(encode(request));
}

ws.on('message', (data: Buffer) => {
  const message = decode(data) as any;

  if (message.Response) {
    const resp = message.Response;
    console.log(`\n[${resp.requestId}] Response:`);

    if (resp.data?.GetInfo) {
      console.log('Server Info:', JSON.stringify(resp.data.GetInfo, null, 2));
    } else if (resp.data?.GetSwapPrice) {
      const price = resp.data.GetSwapPrice;
      const reqInfo = pendingRequests.get(resp.requestId);
      const outputUsdc = price.amountOut / 1_000_000;

      if (reqInfo) {
        const inputHuman = reqInfo.inputAmount / Math.pow(10, reqInfo.inputDecimals);
        console.log(`${reqInfo.inputSymbol} Price:`, {
          amount: `${inputHuman} ${reqInfo.inputSymbol}`,
          value: `$${outputUsdc.toFixed(6)} USDC`,
          unitPrice: `$${(outputUsdc / inputHuman).toFixed(6)}/token`
        });
        pendingRequests.delete(resp.requestId);
      } else {
        console.log('Swap Price:', { outputUSDC: outputUsdc.toFixed(6) });
      }
    } else if (resp.data?.QuoteSwapStreamResponse) {
      console.log('Quote stream started:', resp.data.QuoteSwapStreamResponse);
      if (resp.stream) {
        console.log('Stream ID:', resp.stream.streamId);
      }
    } else {
      console.log(JSON.stringify(resp.data, null, 2));
    }
  } else if (message.Stream) {
    // Streaming quote updates
    const stream = message.Stream;
    console.log(`\n[Stream ${stream.streamId}] Quote update #${stream.seqNo}:`);
    console.log(JSON.stringify(stream.data, null, 2));
  } else if (message.Error) {
    console.error('Error:', message.Error);
  } else {
    console.log('Unknown message:', JSON.stringify(message, null, 2));
  }
});

ws.on('error', (err) => {
  console.error('WebSocket error:', err);
});

ws.on('close', (code, reason) => {
  console.log('Connection closed:', code, reason.toString());
});
