import * as sdk from "@defillama/sdk";
import { FetchOptions, SimpleAdapter } from "../adapters/types";
import { CHAIN } from "../helpers/chains";
import { METRIC } from "../helpers/metrics";
import { getStarknetBlockRange, getStarknetEvents, starknetCall, STARKNET_TRANSFER_SELECTOR } from "../helpers/starknet";
import ADDRESSES from "../helpers/coreAssets.json";

// STARKPad bonding-curve pad: https://voyager.online/contract/0x047736b80d5bc29516bb11bca8a473127510b960606597b2e04d15083ebacc89
const PAD = "0x047736b80d5bc29516bb11bca8a473127510b960606597b2e04d15083ebacc89";
const TRADE = "0x2e0a012a863e6b614014d113e7285b06e30d2999e42e6e03ba2ef6158b0a8f1";

// Swap fee of the STARKPad app (https://starkpad.fun, docs https://starkpad.fun/docs): up to 1% of a swap's input, paid
// to the STARKPad fee recipient in the swap's own transaction. Either the trader transfers it next to a swap through
// Ekubo's router or the StarkPad Router, or AVNU's exchange pays it as the integrator fee of a swap STARKPad routed.
// Fee recipient (also the curve pad's fee_recipient and the fee locker's platform recipient):
// https://voyager.online/contract/0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5
const FEE_RECIPIENT = "0x6c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
// Ekubo Router (https://docs.ekubo.org/integration-guides/reference/contract-addresses)
const EKUBO_ROUTER = "0x199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e";
// StarkPad Router, STARKPad's own split router: https://voyager.online/contract/0x3481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee
const STARKPAD_ROUTER = "0x3481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee";
const ROUTER_SWAPPED = "0x157717768aca88da4ac4279765f09f4d0151823d573537fbbeb950cdbd9a870"; // Swapped(sender, recipient, token_in, amount_in, token_out, amount_out, paths)
// AVNU Exchange (https://doc.avnu.fi/resources/contracts)
const AVNU_EXCHANGE = "0x4270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
const AVNU_SWAP = "0xe316f0d9d2a3affa97de1d99bb2aac0538e2666d0d8545545ead241ef0ccab"; // Swap(taker, sell, sell_amount, buy, buy_amount, beneficiary)
// Only fees paid in these tokens are counted. Fees paid in a launched token (the input of a sell through Ekubo's
// router) have no reliable price and are left out.
const SWAP_FEE_TOKENS = [ADDRESSES.starknet.STRK, ADDRESSES.starknet.ETH, ADDRESSES.starknet.USDC_CIRCLE, ADDRESSES.starknet.USDT];
const MAX_SWAP_FEE_BPS = 100n; // the app's swap fee never exceeds 1%; a larger transfer is not a swap fee

const PLATFORM_FEES = "Curve Platform Fees";
const SWAP_FEES_TO_TREASURY = "Swap Fees To Treasury";
const LAUNCH_PREMIUM = "Anti-Snipe Launch Premium";
const PLATFORM_TO_TREASURY = "Curve Platform Fees To Treasury";
const PREMIUM_TO_TREASURY = "Launch Premium To Treasury";
const CREATOR_SHARE = "Curve Creator Fees To Creators";

const GET_LAUNCH = {
  name: "get_launch", type: "function", customInput: "address",
  inputs: [{ name: "token", type: "felt" }],
  outputs: ["exists", "creator", "quote"].map((name) => ({ name, type: "felt" })),
};

const hex = (value: string | bigint) => `0x${BigInt(value).toString(16)}`;
const u256 = (low: string, high: string) => BigInt(low) + (BigInt(high) << 128n);

type BlockRange = { fromBlock: number; toBlock: number };

export async function getCurveTrades(options: FetchOptions, range?: BlockRange) {
  const { fromBlock, toBlock } = range ?? await getStarknetBlockRange(options);
  const events = await getStarknetEvents({ fromBlock, toBlock, keys: [[TRADE]], address: PAD });
  if (!events.length) return [];

  const tokens = [...new Set(events.map((e) => hex(e.keys[1])))];
  const launches: any[] = await sdk.chains.starknet.multiCall({
    target: PAD, abi: GET_LAUNCH, calls: tokens.map((token) => ({ params: [token] })),
  });
  const quoteOf = new Map(tokens.map((token, i) => [token, hex(launches[i].quote)]));

  // Trade data: recipient, is_buy, quote_amount, token_amount, curve_quote, protocol_fee, creator_fee,
  // premium_fee, 4 reserves (u256 = low, high), timestamp. keys: selector, token, user.
  return events.map(({ keys, data: d }) => {
    if (d.length !== 23) throw new Error(`Unexpected STARKPad Trade layout (${d.length} felts)`);
    const quote = quoteOf.get(hex(keys[1]));
    if (!quote || BigInt(quote) === 0n) throw new Error(`Unknown STARKPad launch ${keys[1]}`);
    return {
      quote,
      isBuy: BigInt(d[1]) === 1n,
      quoteAmount: u256(d[2], d[3]), // buys: total paid incl. fees; sells: net received
      curveQuote: u256(d[6], d[7]), // buys: curve cost; sells: gross out of the curve
      protocolFee: u256(d[8], d[9]),
      creatorFee: u256(d[10], d[11]),
      premiumFee: u256(d[12], d[13]),
    };
  });
}

// Swap fees the STARKPad app charged in the window: transfers to the fee recipient that sit in the same transaction as
// the swap they were charged on. Anything else the wallet receives (pool fee collections, which STARKPad Pools reports
// from the swaps themselves, the wallet's own swaps, plain transfers) is not a swap fee and is skipped.
async function getSwapFees({ fromBlock, toBlock }: BlockRange) {
  const feeTokens = new Set(SWAP_FEE_TOKENS.map(hex));
  const transfers = (await getStarknetEvents({ fromBlock, toBlock, keys: [[STARKNET_TRANSFER_SELECTOR], [], [FEE_RECIPIENT]] }))
    .filter((e) => e.keys.length === 3 && e.data.length === 2 && feeTokens.has(hex(e.from_address)) && hex(e.keys[1]) !== FEE_RECIPIENT);
  const fees: { token: string; amount: bigint }[] = [];
  const receipts = new Map<string, any>();

  for (const transfer of transfers) {
    // One receipt per fee payment (a handful a day): the swap it belongs to is only visible in its transaction.
    if (!receipts.has(transfer.transaction_hash))
      receipts.set(transfer.transaction_hash, await starknetCall("starknet_getTransactionReceipt", [transfer.transaction_hash]));
    const events: { from_address: string; keys: string[]; data: string[] }[] = receipts.get(transfer.transaction_hash).events;
    const token = hex(transfer.from_address);
    const payer = hex(transfer.keys[1]);
    const amount = u256(transfer.data[0], transfer.data[1]);

    let swapped = 0n; // the swap amount the fee was charged on, fee included
    if (payer === AVNU_EXCHANGE) {
      // integrator fee: taken from the sold token, or from the bought one when the sold token cannot carry it
      const swap = events.find(({ from_address, keys, data: d }) => hex(from_address) === AVNU_EXCHANGE && hex(keys[0]) === AVNU_SWAP
        && d.length >= 8 && hex(d[0]) !== FEE_RECIPIENT && hex(d[7]) !== FEE_RECIPIENT && [hex(d[1]), hex(d[4])].includes(token));
      if (swap) swapped = (hex(swap.data[1]) === token ? u256(swap.data[2], swap.data[3]) : u256(swap.data[5], swap.data[6])) + amount;
    } else {
      for (const { from_address, keys, data: d } of events) {
        const emitter = hex(from_address);
        // the trader's input, sent to Ekubo's router in the same token as the fee
        if (emitter === token && hex(keys[0]) === STARKNET_TRANSFER_SELECTOR && keys.length === 3 && hex(keys[1]) === payer && hex(keys[2]) === EKUBO_ROUTER)
          swapped += u256(d[0], d[1]);
        // or pulled by the StarkPad Router
        if (emitter === STARKPAD_ROUTER && hex(keys[0]) === ROUTER_SWAPPED && hex(keys[1]) === payer && hex(d[0]) === token)
          swapped += u256(d[1], d[2]);
      }
      if (swapped > 0n) swapped += amount;
    }
    if (swapped > 0n && amount * 10_000n <= swapped * MAX_SWAP_FEE_BPS) fees.push({ token, amount });
  }
  return fees;
}

const fetch = async (options: FetchOptions) => {
  const range = await getStarknetBlockRange(options);
  const dailyFees = options.createBalances();
  const dailyRevenue = options.createBalances();
  const dailySupplySideRevenue = options.createBalances();

  for (const { token, amount } of await getSwapFees(range)) {
    dailyFees.add(token, amount, METRIC.TRADING_FEES);
    dailyRevenue.add(token, amount, SWAP_FEES_TO_TREASURY);
  }

  for (const t of await getCurveTrades(options, range)) {
    dailyFees.add(t.quote, t.protocolFee, PLATFORM_FEES);
    dailyRevenue.add(t.quote, t.protocolFee, PLATFORM_TO_TREASURY);
    if (t.premiumFee > 0n) {
      dailyFees.add(t.quote, t.premiumFee, LAUNCH_PREMIUM);
      dailyRevenue.add(t.quote, t.premiumFee, PREMIUM_TO_TREASURY);
    }
    dailyFees.add(t.quote, t.creatorFee, METRIC.CREATOR_FEES);
    dailySupplySideRevenue.add(t.quote, t.creatorFee, CREATOR_SHARE);
  }

  return {
    dailyFees, dailyUserFees: dailyFees.clone(), dailyRevenue,
    dailyProtocolRevenue: dailyRevenue.clone(), dailySupplySideRevenue,
  };
};

const methodology = {
  Fees: "Trading fees paid by users on STARKPad bonding curves: the platform fee (1% at launch of the pad), the creator fee (0.3%) and, in the first seconds of a launch, an optional anti-snipe premium. Plus the swap fee of the STARKPad app (up to 1% of a swap's input), counted when it is paid in STRK, ETH, USDC or USDT in the same transaction as the swap. Excludes swap fees paid in launched tokens, the 0.5% of supply a direct launch pays in its own token, and bridge fees charged outside a swap. Fees in the Ekubo pool a token graduates into are reported under STARKPad Pools.",
  UserFees: "Trading fees paid by users on STARKPad bonding curves, including the creator fee and any anti-snipe premium, and the STARKPad app's swap fee paid in STRK, ETH, USDC or USDT.",
  Revenue: "The platform fee and anti-snipe premium on bonding-curve trades and the STARKPad app's swap fee, paid to the STARKPad fee recipient. Referral rewards (20% of the platform fee on trades by referred traders), which STARKPad pays later in batches from that wallet, are not deducted.",
  ProtocolRevenue: "The platform fee and anti-snipe premium on bonding-curve trades and the STARKPad app's swap fee, sent to the STARKPad fee recipient, before referral rewards paid later from that wallet.",
  SupplySideRevenue: "The creator fee on bonding-curve trades, paid to the token creator or to the token's holders when its creator share is community-owned.",
};

const breakdownMethodology = {
  Fees: {
    [PLATFORM_FEES]: "Platform fee on every curve buy and sell, emitted as protocol_fee in the pad's Trade event.",
    [LAUNCH_PREMIUM]: "Optional anti-snipe premium a creator can set for the first seconds of a launch, emitted as premium_fee.",
    [METRIC.CREATOR_FEES]: "Creator fee on every curve buy and sell, emitted as creator_fee.",
    [METRIC.TRADING_FEES]: "Swap fee of the STARKPad app: the trader's transfer to the STARKPad fee recipient next to a swap through Ekubo's router or the StarkPad Router, or the integrator fee AVNU's exchange pays on a swap STARKPad routed. STRK, ETH, USDC and USDT only.",
  },
  UserFees: {
    [PLATFORM_FEES]: "Platform fee paid by traders on the curve.",
    [LAUNCH_PREMIUM]: "Anti-snipe premium paid by early buyers.",
    [METRIC.CREATOR_FEES]: "Creator fee paid by traders on the curve.",
    [METRIC.TRADING_FEES]: "Swap fee paid by traders who swap in the STARKPad app.",
  },
  Revenue: {
    [PLATFORM_TO_TREASURY]: "Platform fee transferred to the STARKPad fee recipient, before referral rewards paid later from that wallet.",
    [PREMIUM_TO_TREASURY]: "Anti-snipe premium transferred to the STARKPad fee recipient.",
    [SWAP_FEES_TO_TREASURY]: "Swap fee of the STARKPad app received by the STARKPad fee recipient, before referral rewards paid later from that wallet.",
  },
  ProtocolRevenue: {
    [PLATFORM_TO_TREASURY]: "Platform fee transferred to the STARKPad fee recipient, before referral rewards paid later from that wallet.",
    [PREMIUM_TO_TREASURY]: "Anti-snipe premium transferred to the STARKPad fee recipient.",
    [SWAP_FEES_TO_TREASURY]: "Swap fee of the STARKPad app received by the STARKPad fee recipient, before referral rewards paid later from that wallet.",
  },
  SupplySideRevenue: {
    [CREATOR_SHARE]: "Creator fee paid to the token creator, or accrued to the token's holders when community-owned.",
  },
};

const adapter: SimpleAdapter = {
  version: 2,
  pullHourly: true,
  chains: [CHAIN.STARKNET],
  start: "2026-10-16",
  fetch,
  methodology,
  breakdownMethodology,
};

export default adapter;
