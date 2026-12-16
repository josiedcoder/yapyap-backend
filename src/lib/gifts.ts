import { config } from "../config.js";

/** The gift catalogue. Hosts earn one Gold for every coin a gift costs. */
export const GIFTS = [
  { id: "rose", name: "Rose", coins: 1 },
  { id: "clap", name: "Applause", coins: 5 },
  { id: "mic", name: "Microphone", coins: 20 },
  { id: "fire", name: "Fire", coins: 50 },
  // Big gifts: these play a full-screen animation with sound for everyone in the live.
  { id: "crown", name: "Crown", coins: 199 },
  { id: "drum", name: "Talking Drum", coins: 299 },
  { id: "rocket", name: "Rocket", coins: 999 },
  { id: "car", name: "Sports Car", coins: 1999 },
  { id: "lion", name: "King Lion", coins: 2999 },
  { id: "jet", name: "Private Jet", coins: 4999 },
  { id: "palace", name: "Gold Palace", coins: 9999 },
  // Only Premium members can send these.
  { id: "goldheart", name: "Golden Heart", coins: 25, premium: true },
  { id: "diamond", name: "Diamond", coins: 99, premium: true },
] as const;

export type GiftId = (typeof GIFTS)[number]["id"];

export function giftById(id: string) {
  return GIFTS.find((gift) => gift.id === id);
}

export function isPremiumGift(gift: (typeof GIFTS)[number]) {
  return "premium" in gift && gift.premium;
}

/** Coin packs. Prices are what the stores will charge once in-app purchase is on. */
export const COIN_PACKS = [
  { id: "c100", coins: 100, price: "₦1,500" },
  { id: "c300", coins: 300, price: "₦4,200" },
  { id: "c600", coins: 600, price: "₦8,000", bonus: 30 },
  { id: "c1200", coins: 1200, price: "₦15,500", bonus: 100, popular: true },
  { id: "c3000", coins: 3000, price: "₦37,000", bonus: 300 },
  { id: "c6000", coins: 6000, price: "₦72,000", bonus: 800 },
] as const;

/** What one Gold is worth in naira when cashed out: the creator's share of a coin. */
export const GOLD_VALUE_NGN = Math.floor(config.CREATOR_SHARE * config.COIN_VALUE_NGN * 100) / 100;
