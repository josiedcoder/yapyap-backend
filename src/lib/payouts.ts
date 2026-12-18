import { z } from "zod";
import { banksByCountry } from "./banks.js";
import { countryCode } from "./params.js";

/** USDT networks we pay on, and what their wallet addresses look like. */
export const NETWORKS = {
  TRC20: { label: "USDT on Tron (TRC20)", address: /^T[1-9A-HJ-NP-Za-km-z]{33}$/ },
  BEP20: { label: "USDT on BNB Smart Chain (BEP20)", address: /^0x[0-9a-fA-F]{40}$/ },
  ERC20: { label: "USDT on Ethereum (ERC20)", address: /^0x[0-9a-fA-F]{40}$/ },
} as const;

const name = z.string().trim().min(2, "Add the name on the account").max(80);

/** A payout method as sent by the app, checked for its type. */
export const payoutMethodSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("bank"),
      country: countryCode,
      bankName: z.string().trim().min(2).max(80),
      accountNumber: z.string().trim().max(40),
      accountName: name,
    }),
    z.object({ type: z.literal("crypto"), network: z.enum(["TRC20", "BEP20", "ERC20"]), address: z.string().trim().max(80) }),
    z.object({ type: z.literal("paypal"), email: z.string().trim().toLowerCase().email("That email doesn’t look right").max(120) }),
  ])
  .superRefine((m, ctx) => {
    if (m.type === "bank") {
      const listed = banksByCountry[m.country];
      if (listed && !listed.includes(m.bankName)) ctx.addIssue({ code: "custom", path: ["bankName"], message: "Pick your bank from the list" });
      const digits = m.accountNumber.replace(/\s+/g, "");
      if (m.country === "NG" ? !/^\d{10}$/.test(digits) : !/^[A-Za-z0-9]{6,34}$/.test(digits))
        ctx.addIssue({ code: "custom", path: ["accountNumber"], message: m.country === "NG" ? "Nigerian account numbers have 10 digits" : "That account number doesn’t look right" });
    }
    if (m.type === "crypto" && !NETWORKS[m.network].address.test(m.address))
      ctx.addIssue({ code: "custom", path: ["address"], message: `That isn’t a ${m.network} address. Check the network and paste it again.` });
  })
  .transform((m) => (m.type === "bank" ? { ...m, accountNumber: m.accountNumber.replace(/\s+/g, "") } : m));

export type PayoutMethod = z.infer<typeof payoutMethodSchema>;

/** "GTBank ••4821", "USDT TRC20 ••x9Kp", "PayPal a•••@gmail.com": enough to recognise, not to copy. */
export function payoutLabel(m: { type: string; bankName?: string | null; accountNumber?: string | null; network?: string | null; address?: string | null; email?: string | null }) {
  if (m.type === "bank") return `${m.bankName} ••${(m.accountNumber ?? "").slice(-4)}`;
  if (m.type === "crypto") return `USDT ${m.network} ••${(m.address ?? "").slice(-4)}`;
  const [user = "", domain = ""] = (m.email ?? "").split("@");
  return `PayPal ${user.slice(0, 1)}•••@${domain}`;
}
