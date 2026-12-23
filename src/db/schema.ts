import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Media columns hold an object key in the bucket ("yapyap/media/...", "yapyap/seed/...")
// or a full URL; the API turns keys into signed links when it answers.

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const users = pgTable(
  "users",
  {
    id: id(),
    handle: text("handle").notNull(),
    name: text("name").notNull(),
    email: text("email"),
    passwordHash: text("password_hash"),
    appleSub: text("apple_sub"),
    googleSub: text("google_sub"),
    avatar: text("avatar"),
    /** A big portrait for the profile header and Discover. */
    photo: text("photo"),
    /** The profile gallery, in order, up to 9. The first is also `photo`. */
    photos: text("photos").array().notNull().default(sql`'{}'::text[]`),
    bio: text("bio").notNull().default(""),
    city: text("city"),
    /** Where they live, as a two-letter code (NG, GH…). Not the same as nationality. */
    country: text("country"),
    /** Their state, province or region (Lagos, Gauteng, California), confirmed in sign-up. */
    region: text("region"),
    /** What they're into (Music, Comedy…), picked from the app's list in sign-up. */
    interests: text("interests").array().notNull().default(sql`'{}'::text[]`),
    /** The part of the city they're in, e.g. Wuse. Only the name is kept, never coordinates. */
    town: text("town"),
    /** Shown to others on Discover. New accounts choose while setting up; off until then. */
    discoverable: boolean("discoverable").notNull().default(false),
    /** Others can't open their followers and following lists (the counts still show). */
    hideFollows: boolean("hide_follows").notNull().default(false),
    /** Others don't see when they were last in the app. */
    hideLastSeen: boolean("hide_last_seen").notNull().default(false),
    /** "woman" or "man", chosen while signing up. Discover shows people the other one. */
    gender: text("gender"),
    nationality: text("nationality"),
    job: text("job"),
    languages: text("languages"),
    verified: boolean("verified").notNull().default(false),
    /** When they passed the selfie check. Null for ticks given by hand (sample hosts). */
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    /** Seeded sample people. */
    demo: boolean("demo").notNull().default(false),
    /** The YapLive Support account: admins answer support chats as it. One of these. */
    support: boolean("support").notNull().default(false),
    /** Seeded people: followers they "already had", added to real follows when shown. */
    baseFollowers: integer("base_followers").notNull().default(0),
    /** Spendable balance. */
    coins: integer("coins").notNull().default(0),
    /**
     * Bonus coins from daily rewards: spent on gifts before coins. The person who gets a gift
     * paid with them gains charm and ranking, but no Gold to cash out.
     */
    bonusCoins: integer("bonus_coins").notNull().default(0),
    /** From daily check-ins and tasks. The level counts it on top of coins spent. */
    xp: integer("xp").notNull().default(0),
    /** Their IANA time zone (Africa/Lagos), from the app: daily rewards reset at their midnight. */
    timezone: text("timezone"),
    /** A creator's Spotlight from finishing the creator tasks: their lives show first until then. */
    spotlightUntil: timestamp("spotlight_until", { withTimezone: true }),
    /** Earned and not yet cashed out. */
    stars: integer("stars").notNull().default(0),
    /** Everything ever earned: the "charm" score. */
    starsTotal: integer("stars_total").notNull().default(0),
    /** Coins ever spent on gifts, tickets and houses: the "wealth" score. */
    coinsSpent: integer("coins_spent").notNull().default(0),
    /** No longer used (chats aren't gated by gifts since 2026-12-16); kept so no data is dropped. */
    giftToMessage: integer("gift_to_message"),
    /** Premium (unlimited chats and more) until then; null or past = not Premium. */
    premiumUntil: timestamp("premium_until", { withTimezone: true }),
    /** When this month's Premium coins were given; once a month. */
    premiumCoinsAt: timestamp("premium_coins_at", { withTimezone: true }),
    /** Premium Discover boost: shown first until then. One a week. */
    boostUntil: timestamp("boost_until", { withTimezone: true }),
    /** Finished the profile step after signing up. */
    profileDone: boolean("profile_done").notNull().default(false),
    onlineUntil: timestamp("online_until", { withTimezone: true }),
    /** Push categories this person turned off (lives, messages, gifts…). The bell still gets them. */
    /** PK battles won, and wins in a row (back to 0 on a loss). */
    pkWins: integer("pk_wins").notNull().default(0),
    pkStreak: integer("pk_streak").notNull().default(0),
    pushMuted: text("push_muted").array().notNull().default(sql`'{}'::text[]`),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("users_handle_key").on(t.handle),
    uniqueIndex("users_email_key").on(sql`lower(${t.email})`),
    uniqueIndex("users_apple_key").on(t.appleSub),
    uniqueIndex("users_google_key").on(t.googleSub),
  ],
);

export const follows = pgTable(
  "follows",
  {
    followerId: uuid("follower_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    followeeId: uuid("followee_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.followerId, t.followeeId] }), index("follows_followee_idx").on(t.followeeId)],
);

export const blocks = pgTable(
  "blocks",
  {
    blockerId: uuid("blocker_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    blockedId: uuid("blocked_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.blockerId, t.blockedId] })],
);

/**
 * Two accounts an admin hid from each other: like a block both ways, but neither of them
 * set it and neither is told. Stored once per pair, smaller id first.
 */
export const accountHides = pgTable(
  "account_hides",
  {
    aId: uuid("a_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    bId: uuid("b_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.aId, t.bId] }), index("account_hides_b_idx").on(t.bId)],
);

/**
 * Asking for the blue tick: a short video following the face steps (look, turn left, turn
 * right, blink) and a photo of a government ID. An admin looks and approves or declines.
 * The files are private and deleted once it's decided; the row stays as the record.
 */
export const verificationRequests = pgTable(
  "verification_requests",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["pending", "approved", "rejected"] }).notNull().default("pending"),
    video: text("video"),
    idPhoto: text("id_photo"),
    /** national_id, passport, drivers_licence, voters_card, other */
    idType: text("id_type").notNull(),
    /** Why it was declined, shown to them. */
    note: text("note"),
    reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("verification_requests_status_idx").on(t.status, t.createdAt), index("verification_requests_user_idx").on(t.userId, t.createdAt)],
);

export const reports = pgTable("reports", {
  id: id(),
  reporterId: uuid("reporter_id").references(() => users.id, { onDelete: "set null" }),
  /** user, live, story, message, house_post, event */
  subject: text("subject").notNull(),
  subjectId: text("subject_id").notNull(),
  reason: text("reason").notNull(),
  createdAt: createdAt(),
});

export const houseAccess = pgEnum("house_access", ["free", "private", "paid"]);

export const houses = pgTable("houses", {
  id: id(),
  slug: text("slug").notNull().unique(),
  hostId: uuid("host_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  about: text("about").notNull().default(""),
  cover: text("cover"),
  access: houseAccess("access").notNull().default("free"),
  /** Paid houses: coins for 30 days. */
  coins: integer("coins"),
  tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
  /** Hidden houses only show in lists and search for their members; others need the link. */
  hidden: boolean("hidden").notNull().default(false),
  /** Seeded houses show a believable member count before real people join. */
  baseMembers: integer("base_members").notNull().default(0),
  createdAt: createdAt(),
});

export const houseMembers = pgTable(
  "house_members",
  {
    houseId: uuid("house_id").notNull().references(() => houses.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /**
     * requested: asked to join a private house. declined: the host said no; kept so the person
     * sees it, and they can ask again a week later (createdAt is when it was declined).
     */
    status: text("status", { enum: ["member", "requested", "declined"] }).notNull().default("member"),
    /** Paid houses: membership runs out. */
    until: timestamp("until", { withTimezone: true }),
    lastReadAt: timestamp("last_read_at", { withTimezone: true }).notNull().defaultNow(),
    /** Muted: no pushes for new messages, and the house leaves the Houses tab's unread count. */
    muted: boolean("muted").notNull().default(false),
    /** The last push about new messages, so a busy house sends one until it's read (or one per 10 minutes). */
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.houseId, t.userId] }), index("house_members_user_idx").on(t.userId)],
);

export const housePosts = pgTable(
  "house_posts",
  {
    id: id(),
    houseId: uuid("house_id").notNull().references(() => houses.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["text", "photo", "poll", "voice", "system"] }).notNull(),
    text: text("text"),
    image: text("image"),
    /** Voice notes: the recording and how long it is. */
    audio: text("audio"),
    seconds: integer("seconds"),
    question: text("question"),
    options: jsonb("options").$type<string[]>(),
    closesAt: timestamp("closes_at", { withTimezone: true }),
    /** The message this one answers; kept as a quote above it. */
    replyTo: uuid("reply_to").references((): AnyPgColumn => housePosts.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("house_posts_house_idx").on(t.houseId, t.createdAt)],
);

export const housePostLikes = pgTable(
  "house_post_likes",
  {
    postId: uuid("post_id").notNull().references(() => housePosts.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.userId] })],
);

export const pollVotes = pgTable(
  "poll_votes",
  {
    postId: uuid("post_id").notNull().references(() => housePosts.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    option: integer("option").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.userId] })],
);

export const lives = pgTable(
  "lives",
  {
    id: id(),
    hostId: uuid("host_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["solo", "group"] }).notNull().default("solo"),
    title: text("title"),
    category: text("category").notNull().default("Chat"),
    /** Group lives: a featured image for the tile. */
    cover: text("cover"),
    houseId: uuid("house_id").references(() => houses.id, { onDelete: "set null" }),
    status: text("status", { enum: ["live", "ended"] }).notNull().default("live"),
    /** Seeded lives: no camera behind them; they play a sample clip or show a photo, and never end. */
    demo: boolean("demo").notNull().default(false),
    demoVideo: text("demo_video"),
    demoPoster: text("demo_poster"),
    viewers: integer("viewers").notNull().default(0),
    peakViewers: integer("peak_viewers").notNull().default(0),
    /** Stars the host (and guests) earned in this live. */
    stars: integer("stars").notNull().default(0),
    newFollowers: integer("new_followers").notNull().default(0),
    hostSeenAt: timestamp("host_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /** Waiting for a random PK match since then. */
    pkWaitingSince: timestamp("pk_waiting_since", { withTimezone: true }),
    /** Group lives: everyone who comes in is asked up, and saying yes takes a free seat straight away. */
    inviteToStage: boolean("invite_to_stage").notNull().default(false),
    /** Group lives: how many seats the stage has, host included (4, 6 or 9). Null means the most. */
    seats: integer("seats"),
    /** An optional goal the host shows at the top, reached with Stars from gifts in this live. */
    goalText: text("goal_text"),
    goalTarget: integer("goal_target"),
    /** Hearts from double-taps and the like button. */
    likes: integer("likes").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [index("lives_status_idx").on(t.status, t.startedAt), index("lives_host_idx").on(t.hostId)],
);

/** People on stage in a group live, and those asking to come up. */
export const liveStage = pgTable(
  "live_stage",
  {
    liveId: uuid("live_id").notNull().references(() => lives.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["requested", "invited", "on"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.liveId, t.userId] })],
);

export const liveMessages = pgTable(
  "live_messages",
  {
    id: id(),
    liveId: uuid("live_id").notNull().references(() => lives.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["chat", "gift", "join", "system"] }).notNull(),
    text: text("text").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("live_messages_live_idx").on(t.liveId, t.createdAt)],
);

/** Every gift sent anywhere: lives, messages. */
export const giftSends = pgTable(
  "gift_sends",
  {
    id: id(),
    fromId: uuid("from_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    toId: uuid("to_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    liveId: uuid("live_id").references(() => lives.id, { onDelete: "set null" }),
    giftId: text("gift_id").notNull(),
    count: integer("count").notNull().default(1),
    coins: integer("coins").notNull(),
    /** The part of `coins` paid with bonus coins (no Gold for it). */
    bonusCoins: integer("bonus_coins").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index("gift_sends_live_idx").on(t.liveId), index("gift_sends_to_idx").on(t.toId, t.createdAt), index("gift_sends_from_idx").on(t.fromId, t.createdAt), index("gift_sends_time_idx").on(t.createdAt)],
);

/** Every change to a balance, coins or stars, with what caused it. */
export const ledger = pgTable(
  "ledger",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    currency: text("currency", { enum: ["coins", "stars", "bonus"] }).notNull(),
    amount: integer("amount").notNull(),
    /** topup, gift, live_gift, dm_gift, ticket, house, bonus, check_in, task */
    source: text("source").notNull(),
    label: text("label").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("ledger_user_idx").on(t.userId, t.createdAt)],
);

export const events = pgTable("events", {
  id: id(),
  hostId: uuid("host_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  about: text("about").notNull().default(""),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  online: boolean("online").notNull().default(true),
  place: text("place").notNull().default(""),
  /** Two-letter code. Online events: the host's country; in person: where it happens. */
  country: text("country"),
  /** In-person events: the state, province or region it's in (Lagos, Gauteng, California). */
  region: text("region"),
  cover: text("cover"),
  /** Online events: a ticket in coins. */
  coins: integer("coins"),
  /** Offline events: what's paid at the door, as written by the host (₦5,000). */
  price: text("price"),
  baseGoing: integer("base_going").notNull().default(0),
  /** When ticket holders were told it's about to start. */
  remindedAt: timestamp("reminded_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("events_starts_idx").on(t.startsAt), index("events_host_idx").on(t.hostId, t.startsAt)]);

export const tickets = pgTable(
  "tickets",
  {
    eventId: uuid("event_id").notNull().references(() => events.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.userId] }), index("tickets_user_idx").on(t.userId)],
);

export const stories = pgTable(
  "stories",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["image", "video"] }).notNull(),
    media: text("media").notNull(),
    poster: text("poster"),
    caption: text("caption"),
    createdAt: createdAt(),
    /** Gone from the story rail after this; still a moment on the profile. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull().default(sql`now() + interval '24 hours'`),
  },
  (t) => [index("stories_user_idx").on(t.userId, t.createdAt)],
);

export const storyViews = pgTable(
  "story_views",
  {
    storyId: uuid("story_id").notNull().references(() => stories.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.storyId, t.userId] })],
);

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    /** The two people, the smaller id first. */
    aId: uuid("a_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    bId: uuid("b_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    startedBy: uuid("started_by").notNull(),
    /** False while it's a request the other person hasn't accepted. */
    accepted: boolean("accepted").notNull().default(false),
    aReadAt: timestamp("a_read_at", { withTimezone: true }),
    bReadAt: timestamp("b_read_at", { withTimezone: true }),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * When the person who started it could start writing: one of their free chats for the
     * month, coins, Premium, or the other person wrote first ("reply"). Null = not yet.
     */
    unlockedAt: timestamp("unlocked_at", { withTimezone: true }),
    unlockedVia: text("unlocked_via", { enum: ["free", "coins", "premium", "reply", "legacy"] }),
    /** Support chats: what it's about (complaint, suggestion…) and whether it's still open. */
    topic: text("topic"),
    supportStatus: text("support_status", { enum: ["open", "resolved"] }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("conversations_pair_key").on(t.aId, t.bId), index("conversations_started_idx").on(t.startedBy, t.unlockedVia, t.unlockedAt)],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
    senderId: uuid("sender_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    text: text("text"),
    image: text("image"),
    giftId: text("gift_id"),
    giftCoins: integer("gift_coins"),
    createdAt: createdAt(),
  },
  (t) => [index("messages_conversation_idx").on(t.conversationId, t.createdAt)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "cascade" }),
    /** `account`: news about their own account, like a blue tick from the team. */
    kind: text("kind", { enum: ["live", "follow", "gift", "event", "game", "house", "visit", "mention", "message", "account"] }).notNull(),
    text: text("text").notNull(),
    image: text("image"),
    /** Where tapping goes: { live } | { user } | { event } | { house } | { chat }. */
    target: jsonb("target").$type<Record<string, string>>(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("notifications_user_idx").on(t.userId, t.createdAt)],
);

/**
 * Phones that get pushes: an APNs device token (iPhone, sent straight to Apple) or an FCM
 * token (Android). One row per phone; signing in on a phone moves its token to that account.
 */
export const pushTokens = pgTable(
  "push_tokens",
  {
    token: text("token").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: ["ios", "android"] }).notNull(),
    /** iPhone development builds get their pushes from Apple's sandbox. */
    sandbox: boolean("sandbox").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("push_tokens_user_idx").on(t.userId)],
);

export const profileVisits = pgTable(
  "profile_visits",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    visitorId: uuid("visitor_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    via: text("via"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.visitorId] })],
);

/**
 * A PK battle between two lives: five minutes where each side's viewers send gifts, then a
 * minute for the loser's punishment. Each audience stays in its own live and sees both hosts.
 */
/** A finished game, for the gaming rankings. Games run on the phone, which reports the result. */
export const gameResults = pgTable(
  "game_results",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    game: text("game").notNull(),
    result: text("result", { enum: ["win", "loss", "draw"] }).notNull(),
    /** Online matches the server refereed. Results the app reports itself (vs the computer) are practice. */
    ranked: boolean("ranked").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("game_results_game_idx").on(t.game, t.createdAt), index("game_results_time_idx").on(t.createdAt)],
);

export const matchStatus = pgEnum("match_status", ["waiting", "playing", "done", "cancelled"]);

/**
 * An online game between people. The server deals, rolls and checks every move, so the
 * whole state (every hand, the dice seed) lives here; each player is sent only their view.
 */
export const gameMatches = pgTable(
  "game_matches",
  {
    id: id(),
    game: text("game", { enum: ["ludo", "whot", "basketball", "bowling", "golf", "pool", "snakes", "chess", "checkers", "penalty"] }).notNull(),
    hostId: uuid("host_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: matchStatus("status").notNull().default("waiting"),
    /** Who sits where once it starts: user ids, host first. */
    seats: jsonb("seats").$type<string[]>(),
    state: jsonb("state").$type<unknown>(),
    /** Goes up with every move; the app sends it back so a stale tap can't land twice. */
    version: integer("version").notNull().default(0),
    /** When the computer plays for whoever's turn it is. */
    turnDeadline: timestamp("turn_deadline", { withTimezone: true }),
    winnerId: uuid("winner_id").references(() => users.id, { onDelete: "set null" }),
    /** Quick match: anyone looking for this game can take the empty seat (until it's taken). */
    open: boolean("open").notNull().default(false),
    /** A host playing the computer in their live: it doesn't count in Rankings, and anyone can ask to play them. */
    solo: boolean("solo").notNull().default(false),
    /** The next game between the same people, once someone asks for a rematch. */
    rematchId: uuid("rematch_id"),
    /** Played in this live: everyone watching sees the table, with every hand hidden. */
    liveId: uuid("live_id").references(() => lives.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    index("game_matches_clock_idx").on(t.status, t.turnDeadline),
    index("game_matches_host_idx").on(t.hostId, t.createdAt),
    index("game_matches_open_idx").on(t.game, t.status, t.open),
    index("game_matches_live_idx").on(t.liveId, t.createdAt),
  ],
);

export const matchPlayerStatus = pgEnum("match_player_status", ["invited", "joined", "declined", "left", "requested"]);

/** Who's asked into a match and how they answered. "left" mid-game: the computer plays their seat. */
export const gamePlayers = pgTable(
  "game_players",
  {
    matchId: uuid("match_id").notNull().references(() => gameMatches.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: matchPlayerStatus("status").notNull(),
    createdAt: createdAt(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.matchId, t.userId] }), index("game_players_user_idx").on(t.userId, t.status)],
);

export const pkBattles = pgTable(
  "pk_battles",
  {
    id: id(),
    liveA: uuid("live_a").notNull().references(() => lives.id, { onDelete: "cascade" }),
    liveB: uuid("live_b").notNull().references(() => lives.id, { onDelete: "cascade" }),
    hostA: uuid("host_a").notNull().references(() => users.id, { onDelete: "cascade" }),
    hostB: uuid("host_b").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** invited → active → punishment → ended; or declined / cancelled. */
    status: text("status").notNull().default("invited"),
    scoreA: integer("score_a").notNull().default(0),
    scoreB: integer("score_b").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    punishUntil: timestamp("punish_until", { withTimezone: true }),
    /** "a", "b" or "draw". */
    winner: text("winner"),
    /** Between two sample lives, kept going for test builds. */
    demo: boolean("demo").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("pk_battles_status_idx").on(t.status), index("pk_battles_live_a_idx").on(t.liveA), index("pk_battles_live_b_idx").on(t.liveB)],
);

/**
 * Store purchases (App Store and Google Play, through RevenueCat): one row per store
 * transaction, so a purchase is credited once however many times it's reported.
 */
export const purchases = pgTable(
  "purchases",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** The store's transaction id. */
    transactionId: text("transaction_id").notNull(),
    productId: text("product_id").notNull(),
    kind: text("kind", { enum: ["coins", "premium"] }).notNull(),
    coins: integer("coins").notNull().default(0),
    store: text("store"),
    /** Test purchases (TestFlight, App Review, Play testing): no money changed hands. */
    sandbox: boolean("sandbox").notNull().default(false),
    refundedAt: timestamp("refunded_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("purchases_transaction_idx").on(t.transactionId), index("purchases_user_idx").on(t.userId)],
);

/** Where someone wants their Gold paid: one per person, changed any time. */
export const payoutMethods = pgTable("payout_methods", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  type: text("type", { enum: ["bank", "crypto", "paypal"] }).notNull(),
  /** Bank: the bank's country, two letters. */
  country: text("country"),
  bankName: text("bank_name"),
  accountNumber: text("account_number"),
  accountName: text("account_name"),
  /** Crypto: USDT on TRC20, BEP20 or ERC20, and the wallet address. */
  network: text("network"),
  address: text("address"),
  /** PayPal: the account's email. */
  email: text("email"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A cash-out: the Gold comes off straight away and is paid by hand, then marked paid (or returned). */
export const payouts = pgTable(
  "payouts",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    gold: integer("gold").notNull(),
    /** What it was worth when asked for, in naira. */
    valueNgn: integer("value_ngn").notNull(),
    /** Where to pay, as it was when asked for. */
    method: jsonb("method").notNull(),
    status: text("status", { enum: ["pending", "paid", "returned"] }).notNull().default("pending"),
    note: text("note"),
    createdAt: createdAt(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    index("payouts_user_idx").on(t.userId, t.createdAt),
    index("payouts_status_idx").on(t.status),
    // One cash-out waiting at a time, even if two requests race.
    uniqueIndex("payouts_one_pending_idx").on(t.userId).where(sql`${t.status} = 'pending'`),
  ],
);

/** One a day per person: the day is theirs (their time zone). `streak` counts days in a row. */
export const checkIns = pgTable(
  "check_ins",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    streak: integer("streak").notNull(),
    reward: integer("reward").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] })],
);

/** Progress on a daily task (watch, chat, live30…) on one of their days, and when it was claimed. */
export const taskProgress = pgTable(
  "task_progress",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    task: text("task").notNull(),
    progress: integer("progress").notNull().default(0),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day, t.task] })],
);

/** Settings admins change in the app, by key (e.g. "contact": email and social links). */
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
