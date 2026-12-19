import { z } from "zod";

const list = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4300),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /** Every Redis key this app writes starts with this, so it can share a server. */
  REDIS_PREFIX: z.string().min(1).default("yapyap:"),

  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(60),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(90),
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).default(30),
  BCRYPT_COST: z.coerce.number().int().min(4).max(15).default(11),

  /**
   * Where media goes. "disk": files on this server under MEDIA_DIR, served by the API at
   * PUBLIC_URL/media/… (seed media from seed-media/ in the repo). "s3": a private bucket
   * (Wasabi: YapLive's own bucket since Dec 2026) with signed links.
   */
  STORAGE_DRIVER: z.enum(["disk", "s3"]).default("disk"),
  MEDIA_DIR: z.string().default("data/media"),
  /** This API's own address, as phones reach it: media links and upload links use it. */
  PUBLIC_URL: z.url().default("http://localhost:4300"),
  S3_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default(""),
  S3_ACCESS_KEY_ID: z.string().default(""),
  S3_SECRET_ACCESS_KEY: z.string().default(""),
  S3_PREFIX: z.string().default("yapyap/"),
  MEDIA_URL_TTL_HOURS: z.coerce.number().int().min(2).max(168).default(24),
  /** "1": at start-up, copy media from the disk into the bucket (moving to s3; see lib/media-sync.ts). */
  MEDIA_SYNC_TO_S3: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),

  /** The calls service (../livekit): LiveKit rooms and join tokens for lives. */
  CALLS_URL: z.string().min(1),
  CALLS_APP_KEY: z.string().min(1),
  CALLS_APP_SECRET: z.string().min(1),
  CALLS_WEBHOOK_SECRET: z.string().min(1),
  /** A live ends when its host's app hasn't checked in for this long. */
  LIVE_HOST_GRACE_SECONDS: z.coerce.number().int().min(10).default(90),

  /** Sign in with Apple: the app's bundle ids (Expo Go's too, for development). */
  APPLE_BUNDLE_IDS: list,
  /** Sign in with Google: the OAuth client ids whose ID tokens are accepted. */
  GOOGLE_CLIENT_IDS: list,
  /** Admins, by the email on their account. */
  ADMIN_EMAILS: list,

  /** Emails (password reset codes) go through Resend; off until the key is set. */
  RESEND_API_KEY: z.string().default(""),
  EMAIL_FROM: z.string().default("YapLive <no-reply@fanzyapp.com>"),

  /**
   * Test builds: "on" lets anyone add coins for free from the wallet, until in-app
   * purchase is connected. Stars earned from free coins are not real money.
   */
  TEST_TOPUP: z.enum(["on", "off"]).default("off"),
  /** Cash-out requests. Off until real coins are sold: Gold from free test coins isn't money. */
  CASHOUT: z.enum(["on", "off"]).default("off"),
  CASHOUT_MIN_GOLD: z.coerce.number().int().positive().default(1000),
  /**
   * Creators keep this share of what a gift is worth; YapLive keeps the rest (and pays the
   * stores' fee out of it). One coin spent on someone earns them one Gold.
   */
  CREATOR_SHARE: z.coerce.number().min(0).max(1).default(0.7),
  /** What a coin brings in, in naira: the cheapest it sells for (6,800 for ₦72,000 ≈ ₦10.59). */
  COIN_VALUE_NGN: z.coerce.number().positive().default(10.5),
  /** New chats anyone can start each month (from the 1st, Lagos time) before paying. */
  FREE_CHATS_PER_MONTH: z.coerce.number().int().min(0).default(2),
  /** Coins to start one more chat after the free ones; they go to YapLive, not the person. */
  CHAT_UNLOCK_COINS: z.coerce.number().int().positive().default(30),
  /** Shown on the paywall; the real price comes from the App Store / Play once Premium is on sale. */
  PREMIUM_PRICE_LABEL: z.string().default("$4.99/month"),
  /**
   * In-app purchases through RevenueCat. REVENUECAT_WEBHOOK_AUTH is the Authorization header
   * set on the RevenueCat webhook (POST /v1/purchases/revenuecat); purchases are on when it's
   * set. REVENUECAT_SECRET_KEY (a v2 secret API key of project REVENUECAT_PROJECT_ID) lets the
   * app's "I just bought" check credit at once instead of waiting for the webhook.
   */
  REVENUECAT_WEBHOOK_AUTH: z.string().default(""),
  REVENUECAT_SECRET_KEY: z.string().default(""),
  REVENUECAT_PROJECT_ID: z.string().default("proj1a0554ac"),
  /** The RevenueCat entitlement Premium is sold as. */
  REVENUECAT_PREMIUM_ENTITLEMENT: z.string().default("premium"),
  /** Store product ids: the Premium subscription, and coin packs as COIN_PRODUCT_PREFIX + coins. */
  PREMIUM_PRODUCT_ID: z.string().default("yaplive.premium.monthly"),
  COIN_PRODUCT_PREFIX: z.string().default("yaplive.coins."),
  /**
   * "on" credits test purchases (TestFlight, App Review, Play test tracks) like real ones, which
   * App Review needs. They're marked sandbox, so cash-outs can leave their Gold out.
   */
  REVENUECAT_SANDBOX: z.enum(["on", "off"]).default("on"),
  /** Coins Premium members get each month. */
  PREMIUM_MONTHLY_COINS: z.coerce.number().int().min(0).default(100),
  /** A Discover boost lasts this long, once every BOOST_EVERY_DAYS. */
  BOOST_MINUTES: z.coerce.number().int().positive().default(30),
  BOOST_EVERY_DAYS: z.coerce.number().int().positive().default(7),

  /**
   * Force update: app versions below these see a full-screen "Update YapLive" screen they
   * can't get past. Bump them (e.g. 1.0.1) after the new build is live in the stores.
   */
  MIN_APP_VERSION_IOS: z.string().regex(/^\d+(\.\d+)*$/).default("0.0.0"),
  MIN_APP_VERSION_ANDROID: z.string().regex(/^\d+(\.\d+)*$/).default("0.0.0"),
  /** Where the Update button goes: YapLive in each store. */
  IOS_STORE_URL: z.url().default("https://apps.apple.com/app/id6847519630"),
  ANDROID_STORE_URL: z.url().default("https://play.google.com/store/apps/details?id=com.yap.live"),
  /** Optional line on the update screen, e.g. what the new version brings. */
  UPDATE_MESSAGE: z.string().default(""),

  /**
   * Push, the way Spotip does it: iPhones straight through Apple (APNs, with the team's
   * .p8 push key), Android through Firebase Cloud Messaging. Either half can be left unset;
   * its phones then only get the in-app bell.
   */
  APNS_KEY_ID: z.string().default(""),
  APNS_TEAM_ID: z.string().default("PX4HF7G854"),
  /** The .p8 key, base64-encoded (or pasted as is, newlines and all). */
  APNS_AUTH_KEY: z.string().default(""),
  /**
   * The iPhone app ids pushes go to, newest first. A phone from an older build (the old YapYap app,
   * com.yapyapapp.app) gets its push through the next one, so test phones keep working.
   */
  APNS_TOPICS: z
    .string()
    .default("com.yap.live,com.yapyapapp.app")
    .transform((v) => v.split(",").map((t) => t.trim()).filter(Boolean)),
  /** The Firebase service account JSON, base64-encoded or raw. */
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().default(""),

  CORS_ORIGINS: list,
  TRUST_PROXY: z.coerce.number().int().min(0).default(1),
  DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(10),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const result = schema.safeParse(process.env);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `  ${issue.path.join(".")}: ${issue.message}`).join("\n");
  console.error(`Invalid environment variables:\n${problems}`);
  process.exit(1);
}

export const config = load();
