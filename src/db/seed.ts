import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { config } from "../config.js";
import { db, pool } from "./client.js";
import {
  conversations,
  events,
  follows,
  giftSends,
  houseMembers,
  housePosts,
  profileVisits,
  houses,
  ledger,
  liveMessages,
  liveStage,
  lives,
  messages,
  notifications,
  pollVotes,
  stories,
  tickets,
  users,
} from "./schema.js";
import { seedWorld } from "./seed-world.js";

/** The latest line in each house's chat, so the house list doesn't repeat itself. */
const HOUSE_LAST: Record<string, string> = {
  "lagos-foodies": "Saturday works for me, I'll bring my cousin",
  "glow-gang": "The soft glam tutorial was everything 😍",
  "afrobeats-heads": "That new Tems track is on repeat",
  "ludo-kings": "Rematch tonight, no excuses",
  "creators-circle": "Posting my first live clip tomorrow",
  "football-banter": "Derby prediction: 2-1, mark my words",
  "soft-life": "Zanzibar in March, who's in?",
  "nairobi-hikers": "Meeting at 5:30 at the Ngong Hills gate",
};

// Sample data: the people, lives, stories, events and houses the app showed as mockups,
// now in the database. Seeded people are demo (stock models with made-up names); their
// lives play sample clips and never end. Also makes a tester account with a populated
// inbox, wallet and notifications.
//
//   npm run db:seed            adds the sample data if it isn't there
//   npm run db:seed -- --reset wipes every YapLive table first (real accounts too!)

const reset = process.argv.includes("--reset");
const S = (folder: string, file: string) => `${config.S3_PREFIX}seed/${folder}/${file}`;
const scene = {
  stage: S("scenes", "stage-mic.jpg"),
  blueRoom: S("scenes", "blue-light-room.jpg"),
  mirror: S("scenes", "vanity-mirror.jpg"),
  cafe: S("scenes", "cafe-interior.jpg"),
  camera: S("scenes", "cinema-camera.jpg"),
  beach: S("scenes", "seashore.jpg"),
  mountain: S("scenes", "mountain-dusk.jpg"),
};
const photo = (k: string) => S("photos", `${k}.jpg`);
const clip = (k: string) => ({ video: S("videos", `${k}.mp4`), poster: S("posters", `${k}.jpg`) });
const minutesAgo = (m: number) => new Date(Date.now() - m * 60000);
const daysAhead = (d: number, hour: number, minute = 0) => {
  // Hours are Lagos time (UTC+1).
  const t = new Date(Date.now() + d * 86400000);
  t.setUTCHours(hour - 1, minute, 0, 0);
  return t;
};
const parseCount = (s: string) => Math.round(parseFloat(s) * (s.endsWith("M") ? 1e6 : s.endsWith("K") ? 1e3 : 1));

type Seed = { name: string; verified?: boolean; city: string; job: string; nationality: string; followers: string; bio?: string; photo?: string };
const people: Record<string, Seed> = {
  ama: { name: "Ama", verified: true, city: "Accra", job: "Lifestyle creator", nationality: "Ghanaian", followers: "48.2K", photo: S("posters", "ama-phone.jpg"), bio: "Accra girl, morning gist every weekday at 8. Send a rose if I make you laugh." },
  tunde: { name: "Tunde", verified: true, city: "Lagos", job: "Comedian", nationality: "Nigerian", followers: "120K", photo: S("posters", "tunde-live.jpg"), bio: "Comedian. If you no laugh, I go refund your data. Lives every evening." },
  lerato: { name: "Lerato", city: "Johannesburg", job: "Dancer", nationality: "South African", followers: "9.8K", photo: S("posters", "lerato-dance.jpg"), bio: "Amapiano and anything with a beat. Joburg to the world." },
  bisi: { name: "Bisi", city: "Lagos", job: "Travel vlogger", nationality: "Nigerian", followers: "15.1K", photo: S("posters", "bisi-walk.jpg"), bio: "Showing you Lagos one street at a time." },
  tolu: { name: "Tolu", verified: true, city: "Lagos", job: "Singer", nationality: "Nigerian", followers: "61K", bio: "Singer. Friday Night Jam is my church. New single out soon." },
  adaeze: { name: "Adaeze", verified: true, city: "Enugu", job: "Makeup artist", nationality: "Nigerian", followers: "33K", bio: "Makeup artist. Glow Up Masterclass coming up, get your ticket." },
  zainab: { name: "Zainab", verified: true, city: "Abuja", job: "Fashion designer", nationality: "Nigerian", followers: "27K", bio: "Fashion designer. Ready to wear, made in Abuja." },
  wanjiru: { name: "Wanjiru", city: "Nairobi", job: "Nurse, sings on weekends", nationality: "Kenyan", followers: "4.2K", bio: "Nurse by day, singer on Sundays." },
  thandi: { name: "Thandi", verified: true, city: "Johannesburg", job: "Dancer", nationality: "South African", followers: "18K" },
  fatou: { name: "Fatou", city: "Dakar", job: "Photographer", nationality: "Senegalese", followers: "7.5K" },
  amara: { name: "DJ Amara", verified: true, city: "Accra", job: "DJ", nationality: "Ghanaian", followers: "52K", bio: "DJ. Afrobeats listening parties on Saturdays." },
  efua: { name: "Efua", city: "Kumasi", job: "Student", nationality: "Ghanaian", followers: "1.9K" },
  ngozi: { name: "Ngozi", city: "Port Harcourt", job: "Baker", nationality: "Nigerian", followers: "3.3K" },
  aisha: { name: "Aisha", city: "Kano", job: "Poet", nationality: "Nigerian", followers: "2.6K" },
  yemi: { name: "Yemi", city: "Lagos", job: "Podcaster", nationality: "Nigerian", followers: "21K", bio: "Podcaster. Girls night in every Thursday." },
  imani: { name: "Imani", city: "Dar es Salaam", job: "Hair stylist", nationality: "Tanzanian", followers: "5.7K" },
  grace: { name: "Grace", city: "Kampala", job: "Software developer", nationality: "Ugandan", followers: "3.1K" },
  abena: { name: "Abena", city: "Accra", job: "Radio presenter", nationality: "Ghanaian", followers: "14K" },
  halima: { name: "Halima", city: "Kigali", job: "Artist", nationality: "Rwandan", followers: "2.2K" },
  sade: { name: "Sade", verified: true, city: "Lagos", job: "Model", nationality: "Nigerian", followers: "88K", bio: "Model. AMA every Sunday. Be nice in my comments." },
  naledi: { name: "Naledi", city: "Cape Town", job: "Chef", nationality: "South African", followers: "6.4K" },
  mariam: { name: "Mariam", city: "Addis Ababa", job: "Life coach", nationality: "Ethiopian", followers: "8.9K" },
  titi: { name: "Auntie Titi", city: "Ibadan", job: "Home cook", nationality: "Nigerian", followers: "40K", bio: "Auntie Titi. I cook, you watch, we gist." },
  kofi: { name: "Kofi", city: "Accra", job: "Footballer", nationality: "Ghanaian", followers: "11K" },
  chidi: { name: "Chidi", city: "Lagos", job: "Gamer", nationality: "Nigerian", followers: "19K", bio: "Whot champion three weeks running. Come and try me." },
  kwame: { name: "Kwame", city: "Accra", job: "Photographer", nationality: "Ghanaian", followers: "6.1K" },
  emeka: { name: "Emeka", city: "Owerri", job: "Sports analyst", nationality: "Nigerian", followers: "9.4K", bio: "Football talk without the fighting. Mostly." },
  segun: { name: "Segun", city: "Lagos", job: "Lawyer", nationality: "Nigerian", followers: "2.8K" },
  jabari: { name: "Jabari", city: "Nairobi", job: "Rapper", nationality: "Kenyan", followers: "23K" },
  olu: { name: "Olu", city: "Abeokuta", job: "Barber", nationality: "Nigerian", followers: "5.2K" },
  kojo: { name: "Kojo", city: "Cape Coast", job: "Tour guide", nationality: "Ghanaian", followers: "3.6K" },
};
const languagesFor = (n: string) =>
  n === "Nigerian" ? "English, Pidgin, Yoruba" : n === "Ghanaian" ? "English, Twi" : n === "Kenyan" || n === "Tanzanian" ? "English, Swahili" : "English";

/** The area each sample person is in, by handle. */
const towns: Record<string, string> = {
  ama: "East Legon", tunde: "Surulere", lerato: "Soweto", bisi: "Yaba", tolu: "Lekki", adaeze: "Independence Layout",
  zainab: "Wuse", wanjiru: "Westlands", thandi: "Sandton", fatou: "Plateau", amara: "Osu", efua: "Adum",
  ngozi: "GRA", aisha: "Nassarawa", yemi: "Ikeja", imani: "Masaki", grace: "Kololo", abena: "Labone",
  halima: "Kimihurura", sade: "Victoria Island", naledi: "Sea Point", mariam: "Bole", titi: "Bodija", kofi: "Madina",
  chidi: "Festac", kwame: "Cantonments", emeka: "New Owerri", segun: "Ikoyi", jabari: "Kilimani", olu: "Oke-Ilewo",
  kojo: "Abura", "nkechi.vibes": "Lekki",
};

/** Which country each sample city is in. */
const countryOf: Record<string, string> = {
  Lagos: "NG", Abuja: "NG", Enugu: "NG", "Port Harcourt": "NG", Kano: "NG", Ibadan: "NG", Owerri: "NG", Abeokuta: "NG",
  Accra: "GH", Kumasi: "GH", "Cape Coast": "GH",
  Johannesburg: "ZA", "Cape Town": "ZA",
  Nairobi: "KE",
  Dakar: "SN",
  "Dar es Salaam": "TZ",
  Kampala: "UG",
  Kigali: "RW",
  "Addis Ababa": "ET",
};

/** Towns and countries for sample people seeded before those existed. Leaves anything already set. */
/** Extra gallery photos for a few sample people, so profiles have something to swipe. */
const extraPhotos: Record<string, string[]> = {
  ama: [S("posters", "ama-laugh.jpg"), S("posters", "ama-couch.jpg"), S("posters", "ama-dance.jpg")],
  tunde: [scene.stage],
  yemi: [photo("besties"), scene.blueRoom],
  fatou: [scene.beach],
  adaeze: [scene.mirror],
  zainab: [scene.cafe],
  kofi: [photo("squad")],
};

async function fillPhotos() {
  const sample = or(eq(users.demo, true), eq(users.email, "tester@yapyap.test"));
  const rows = await db.select({ id: users.id, handle: users.handle, photo: users.photo, avatar: users.avatar, photos: users.photos }).from(users).where(sample);
  for (const r of rows) {
    if (r.photos.length > 1) continue;
    const key = r.handle === "nkechi.vibes" ? "nkechi" : r.handle;
    const extra = r.handle === "nkechi.vibes" ? [scene.cafe, scene.beach] : (extraPhotos[key] ?? []);
    const gallery = [...new Set([r.photo, ...extra, r.avatar].filter((k): k is string => !!k))].slice(0, 9);
    await db.update(users).set({ photos: gallery }).where(eq(users.id, r.id));
  }
}

const MEN = new Set(["tunde", "kofi", "chidi", "kwame", "emeka", "segun", "jabari", "olu", "kojo"]);
const genderOf = (handle: string) => (MEN.has(handle) ? "man" : "woman");

async function fillGenders() {
  const rows = await db.select({ id: users.id, handle: users.handle }).from(users).where(and(isNull(users.gender), or(eq(users.demo, true), eq(users.email, "tester@yapyap.test"))));
  for (const r of rows) await db.update(users).set({ gender: r.handle === "nkechi.vibes" ? "woman" : genderOf(r.handle) }).where(eq(users.id, r.id));
}

async function fillPlaces() {
  const sample = or(eq(users.demo, true), eq(users.email, "tester@yapyap.test"));
  for (const [handle, town] of Object.entries(towns)) {
    await db.update(users).set({ town }).where(and(eq(users.handle, handle), isNull(users.town), sample));
  }
  for (const [city, country] of Object.entries(countryOf)) {
    await db.update(users).set({ country }).where(and(eq(users.city, city), isNull(users.country), sample));
  }
}

async function wipe() {
  await db.execute(sql`truncate users, houses, lives, events, stories, conversations, notifications, reports, ledger, gift_sends cascade`);
}

async function main() {
  if (reset) await wipe();
  const [already] = await db.select({ id: users.id }).from(users).where(eq(users.handle, "ama"));
  if (already) {
    await fillPlaces();
    await fillPhotos();
    await fillGenders();
    if (!(await seedWorld())) console.log("Sample data is already there (use --reset to start over).");
    return;
  }

  /* people */
  const id: Record<string, string> = {};
  for (const [key, p] of Object.entries(people)) {
    const followers = parseCount(p.followers);
    const [row] = await db
      .insert(users)
      .values({
        handle: key,
        name: p.name,
        avatar: S("avatars", `${key}.jpg`),
        photo: p.photo ?? photo(key),
        bio: p.bio ?? `${p.job} from ${p.city}. Say hi in my lives.`,
        city: p.city,
        country: countryOf[p.city] ?? null,
        town: towns[key] ?? null,
        discoverable: true,
        gender: genderOf(key),
        nationality: p.nationality,
        job: p.job,
        languages: languagesFor(p.nationality),
        verified: !!p.verified,
        demo: true,
        baseFollowers: followers,
        coins: 1_000_000,
        starsTotal: Math.round(followers * (0.3 + Math.random() * 0.6)),
        coinsSpent: Math.round(2000 + Math.random() * 60000),
        giftToMessage: ["tunde", "sade", "tolu"].includes(key) ? (key === "sade" ? 250 : 100) : null,
        profileDone: true,
        createdAt: new Date(p.verified ? "2025-03-14" : "2026-08-02"),
      })
      .returning({ id: users.id });
    id[key] = row!.id;
  }
  const P = (k: string) => id[k]!;

  /* the tester: Nkechi, with a populated account */
  const testerPassword = process.env.SEED_TESTER_PASSWORD || randomBytes(6).toString("base64url");
  const [tester] = await db
    .insert(users)
    .values({
      handle: "nkechi.vibes",
      name: "Nkechi Obi",
      email: "tester@yapyap.test",
      passwordHash: await bcrypt.hash(testerPassword, 10),
      avatar: S("avatars", "nkechi.jpg"),
      photo: photo("nkechi"),
      bio: "Content creator from Lagos. Lives on Tuesdays and Fridays.",
      city: "Lagos",
      country: "NG",
      town: towns["nkechi.vibes"],
      discoverable: true,
      gender: "woman",
      nationality: "Nigerian",
      job: "Content creator",
      languages: "English, Pidgin, Igbo",
      verified: true,
      coins: 2450,
      stars: 4620,
      starsTotal: 9840,
      coinsSpent: 3214,
      profileDone: true,
    })
    .returning({ id: users.id });
  const me = tester!.id;
  id.nkechi = me;

  /* follows: a web among the sample people, and the tester's lists */
  const keys = Object.keys(people);
  const followRows: { followerId: string; followeeId: string }[] = [];
  for (const a of keys) for (const b of keys) if (a !== b && Math.random() < 0.18) followRows.push({ followerId: P(a), followeeId: P(b) });
  for (const k of ["ama", "tunde", "tolu", "sade", "zainab", "adaeze", "amara", "yemi", "chidi", "lerato"]) followRows.push({ followerId: me, followeeId: P(k) });
  for (const k of ["efua", "kofi", "halima", "segun", "wanjiru", "jabari", "grace", "olu", "naledi", "mariam", "kojo", "aisha", "ama", "yemi"]) followRows.push({ followerId: P(k), followeeId: me });
  await db.insert(follows).values(followRows).onConflictDoNothing();

  /* houses */
  const houseSeeds = [
    { slug: "lagos-foodies", name: "Lagos Foodies", cover: scene.cafe, about: "Where to eat in Lagos, recipes, and Saturday food crawls. Hosted by Auntie Titi.", access: "free", host: "titi", faces: ["ngozi", "segun", "yemi"], base: 8400, tags: ["Food", "Lagos"], joined: true },
    { slug: "glow-gang", name: "Glow Gang", cover: scene.mirror, about: "Makeup tips, product drops and weekly tutorials with Adaeze. Members get the masterclass replay.", access: "paid", coins: 300, host: "adaeze", faces: ["zainab", "imani"], base: 1200, tags: ["Beauty"], joined: true },
    { slug: "afrobeats-heads", name: "Afrobeats Heads", cover: scene.blueRoom, about: "New music, hot takes and listening parties every Saturday.", access: "free", host: "amara", faces: ["chidi", "thandi", "jabari"], base: 22000, tags: ["Music"], joined: true },
    { slug: "ludo-kings", name: "Ludo Kings", cover: photo("boys"), about: "Tournaments, rematches and trash talk.", access: "free", host: "chidi", faces: ["kofi", "efua"], base: 5100, tags: ["Games"], joined: true },
    { slug: "creators-circle", name: "Creators Circle", cover: scene.camera, about: "For creators growing on YapLive. Ask to join and tell us what you make.", access: "private", host: "kwame", faces: ["ama", "bisi"], base: 640, tags: ["Creators"] },
    { slug: "football-banter", name: "Football Banter", cover: photo("squad"), about: "Match threads, predictions and watch parties.", access: "free", host: "emeka", faces: ["kojo", "olu"], base: 14000, tags: ["Sports"] },
    { slug: "soft-life", name: "Soft Life Travel", cover: scene.beach, about: "Weekend trips, beach days and travel deals across Africa.", access: "paid", coins: 150, host: "bisi", faces: ["fatou", "sade"], base: 2300, tags: ["Travel"] },
    { slug: "nairobi-hikers", name: "Nairobi Hikers", cover: scene.mountain, about: "Sunrise hikes around Nairobi. Private so we can share meeting points safely.", access: "private", host: "wanjiru", faces: ["jabari"], base: 390, tags: ["Outdoors"] },
  ] as const;
  const houseId: Record<string, string> = {};
  for (const h of houseSeeds) {
    const [row] = await db
      .insert(houses)
      .values({ slug: h.slug, hostId: P(h.host), name: h.name, about: h.about, cover: h.cover, access: h.access, coins: "coins" in h ? h.coins : null, tags: [...h.tags], baseMembers: h.base })
      .returning({ id: houses.id });
    houseId[h.slug] = row!.id;
    const members = new Set<string>([h.host, ...h.faces, ...keys.filter(() => Math.random() < 0.25)]);
    await db.insert(houseMembers).values([...members].map((k, i) => ({ houseId: row!.id, userId: P(k), createdAt: minutesAgo(10000 - i) })));
    if ("joined" in h && h.joined) {
      await db.insert(houseMembers).values({
        houseId: row!.id,
        userId: me,
        until: h.access === "paid" ? new Date(Date.now() + 20 * 86400000) : null,
        lastReadAt: minutesAgo(h.slug === "glow-gang" ? 600 : h.slug === "lagos-foodies" ? 300 : 1),
      });
    }
    const [a, b, c] = [h.faces[0] ?? "efua", h.faces[1] ?? "kofi", h.faces[2] ?? "grace"];
    await db.insert(housePosts).values({ houseId: row!.id, kind: "system", text: `Welcome to ${h.name}. Be kind, no spam, no selling without asking ${people[h.host]!.name}.`, createdAt: minutesAgo(400) });
    await db.insert(housePosts).values({ houseId: row!.id, userId: P(h.host), kind: "text", text: h.slug === "lagos-foodies" ? "Food crawl this Saturday: Yaba to Surulere, 4 spots. Who is coming?" : `Good morning ${h.name}! What are we talking about today?`, createdAt: minutesAgo(380) });
    await db.insert(housePosts).values({ houseId: row!.id, userId: P(a), kind: "text", text: "Count me in 🙋🏾‍♀️", createdAt: minutesAgo(375) });
    await db.insert(housePosts).values({ houseId: row!.id, userId: P(b), kind: "photo", image: h.cover, text: "From last week", createdAt: minutesAgo(369) });
    const [poll] = await db
      .insert(housePosts)
      .values({
        houseId: row!.id,
        userId: P(h.host),
        kind: "poll",
        question: h.slug === "glow-gang" ? "Which look for Saturday?" : "What should we do next?",
        options: h.slug === "glow-gang" ? ["Soft glam", "Bold lip", "No-makeup makeup"] : ["Group live on Friday", "Meet up in person", "Games night"],
        closesAt: new Date(Date.now() + 2 * 86400000),
        createdAt: minutesAgo(360),
      })
      .returning({ id: housePosts.id });
    await db.insert(pollVotes).values(keys.filter(() => Math.random() < 0.5).map((k) => ({ postId: poll!.id, userId: P(k), option: Math.floor(Math.random() * 3) })));
    await db.insert(housePosts).values({ houseId: row!.id, userId: P(c), kind: "text", text: "Games night please, Ludo Kings vs everyone 😂", createdAt: minutesAgo(349) });
    await db.insert(housePosts).values({ houseId: row!.id, userId: P(a), kind: "text", text: HOUSE_LAST[h.slug] ?? "Saturday works for me", createdAt: minutesAgo(h.slug === "lagos-foodies" ? 20 : 340) });
  }

  /* lives */
  const liveSeeds: { kind: "solo" | "group"; host: string; title: string; viewers: string; cover?: string; clip?: string; guests?: string[]; house?: string; category: string; stars: string; isNew?: boolean }[] = [
    { kind: "group", host: "tolu", title: "Friday Night Jam", viewers: "2.4K", cover: scene.stage, guests: ["adaeze", "kofi", "zainab", "fatou", "chidi"], category: "Music", stars: "12.4K" },
    { kind: "solo", host: "ama", title: "Morning gist with Ama", viewers: "3.1K", clip: "ama-live", category: "Chat", stars: "8.2K" },
    { kind: "solo", host: "tunde", title: "Comedy hour", viewers: "4.8K", clip: "tunde-live", category: "Comedy", stars: "21K" },
    { kind: "group", host: "yemi", title: "Girls' night in", viewers: "1.6K", cover: photo("besties"), guests: ["imani", "ngozi", "abena"], category: "Talk show", stars: "5.9K" },
    { kind: "solo", host: "lerato", title: "Dance practice", viewers: "1.2K", clip: "lerato-dance", category: "Dance", isNew: true, stars: "2.1K" },
    { kind: "solo", host: "zainab", title: "Styling my new collection", viewers: "2.0K", category: "Fashion", stars: "6.7K" },
    { kind: "group", host: "amara", title: "Afrobeats Listening Party", viewers: "1.8K", cover: scene.blueRoom, guests: ["chidi", "wanjiru", "thandi", "segun"], house: "afrobeats-heads", category: "Music", stars: "9.3K" },
    { kind: "solo", host: "bisi", title: "Walking through Lagos", viewers: "690", clip: "bisi-walk", category: "Travel", isNew: true, stars: "1.1K" },
    { kind: "solo", host: "sade", title: "Ask me anything", viewers: "5.6K", category: "Chat", stars: "30K" },
    { kind: "group", host: "emeka", title: "Football banter", viewers: "960", cover: photo("squad"), guests: ["kojo", "olu", "jabari"], category: "Sports", stars: "3.4K" },
    { kind: "solo", host: "wanjiru", title: "Sunday songs", viewers: "530", category: "Music", isNew: true, stars: "780" },
    { kind: "solo", host: "thandi", title: "Amapiano steps", viewers: "410", category: "Dance", stars: "1.4K" },
    { kind: "solo", host: "titi", title: "Cooking jollof live", viewers: "2.2K", category: "Food", stars: "4.0K" },
    { kind: "solo", host: "chidi", title: "Whot tournament", viewers: "299", category: "Games", stars: "920" },
  ];
  const chatLines = ["this is too good", "do the slow one next", "watching from Kigali", "greetings from London", "the vibes tonight", "hola from Mexico City", "first time here, love it", "hahaha stop"];
  const gifters = ["sade", "chidi", "jabari", "abena", "kofi", "efua"];
  const giftChoices = [
    { id: "crown", coins: 199, name: "Crown" },
    { id: "mic", coins: 20, name: "Microphone" },
    { id: "fire", coins: 50, name: "Fire" },
    { id: "rose", coins: 1, name: "Rose" },
  ];
  for (const l of liveSeeds) {
    const c = l.clip ? clip(l.clip) : null;
    const [row] = await db
      .insert(lives)
      .values({
        hostId: P(l.host),
        kind: l.kind,
        title: l.title,
        category: l.category,
        cover: l.cover ?? null,
        houseId: l.house ? houseId[l.house] : null,
        demo: true,
        demoVideo: c?.video ?? null,
        demoPoster: c?.poster ?? null,
        viewers: parseCount(l.viewers),
        peakViewers: parseCount(l.viewers),
        stars: parseCount(l.stars),
        startedAt: minutesAgo(l.isNew ? 5 + Math.random() * 30 : 50 + Math.random() * 90),
      })
      .returning({ id: lives.id });
    const liveId = row!.id;
    if (l.guests) await db.insert(liveStage).values(l.guests.map((g, i) => ({ liveId, userId: P(g), status: "on" as const, createdAt: minutesAgo(40 - i) })));
    await db.insert(liveMessages).values({ liveId, kind: "system", text: "Welcome to the live. Be kind and keep it fun.", createdAt: minutesAgo(30) });
    for (let i = 0; i < 6; i++) {
      const who = keys[Math.floor(Math.random() * keys.length)]!;
      await db.insert(liveMessages).values({ liveId, userId: P(who), kind: "chat", text: chatLines[i % chatLines.length]!, createdAt: minutesAgo(20 - i * 3) });
    }
    for (const [i, g] of gifters.entries()) {
      const gift = giftChoices[i % giftChoices.length]!;
      const count = i === 0 ? 3 : i === 1 ? 5 : 2;
      await db.insert(giftSends).values({ fromId: P(g), toId: P(l.host), liveId, giftId: gift.id, count, coins: gift.coins * count * (6 - i), createdAt: minutesAgo(15 - i) });
    }
  }

  /* stories */
  const storySeeds: [string, { clip?: string; image?: string; caption?: string; hoursAgo: number }[]][] = [
    ["ama", [{ clip: "ama-kisses", caption: "Good morning from Accra", hoursAgo: 2 }, { clip: "ama-dance", caption: "New dance, rate it", hoursAgo: 1 }, { clip: "ama-laugh", hoursAgo: 0.7 }]],
    ["lerato", [{ clip: "lerato-dance", caption: "Park sessions", hoursAgo: 3 }]],
    ["bisi", [{ clip: "bisi-walk", caption: "Lagos, you are something else", hoursAgo: 5 }]],
    ["yemi", [{ image: photo("yemi"), caption: "City lights", hoursAgo: 6 }, { image: photo("besties"), caption: "Recording with the girls tonight", hoursAgo: 4 }]],
    ["fatou", [{ image: scene.beach, caption: "Tarkwa Bay was a whole vibe", hoursAgo: 8 }, { image: photo("fatou"), hoursAgo: 7 }]],
    ["adaeze", [{ image: scene.mirror, caption: "My makeup station tour", hoursAgo: 12 }, { image: photo("adaeze"), caption: "Full beat done", hoursAgo: 11 }]],
    ["kofi", [{ image: photo("kofi"), caption: "Match day", hoursAgo: 20 }]],
    ["thandi", [{ image: photo("thandi"), caption: "Rehearsal tonight", hoursAgo: 22 }]],
    ["tunde", [{ clip: "tunde-live", caption: "Tonight's set was madness", hoursAgo: 30 }, { image: scene.stage, hoursAgo: 31 }]],
    ["nkechi", [{ image: photo("nkechi"), caption: "New week, new energy", hoursAgo: 9 }, { image: scene.cafe, hoursAgo: 40 }, { image: scene.beach, hoursAgo: 70 }]],
  ];
  for (const [who, frames] of storySeeds) {
    for (const f of frames) {
      const created = minutesAgo(f.hoursAgo * 60);
      const c = f.clip ? clip(f.clip) : null;
      await db.insert(stories).values({
        userId: P(who),
        kind: c ? "video" : "image",
        media: c?.video ?? f.image!,
        poster: c?.poster ?? null,
        caption: f.caption ?? null,
        createdAt: created,
        expiresAt: new Date(created.getTime() + 24 * 3600000),
      });
    }
  }

  /* events: always a few days ahead */
  const eventSeeds = [
    { title: "Glow Up Masterclass", host: "adaeze", d: 2, h: 18, online: true, place: "Online", coins: 500, going: 142, cover: scene.mirror, about: "A live, step by step session on soft glam for photos and video. Bring your kit, ask questions as we go, and get the replay for 7 days." },
    { title: "Comedy Night with Tunde", host: "tunde", d: 1, h: 20, online: true, place: "Online · Tunde", coins: 200, going: 830, cover: S("posters", "tunde-live.jpg"), about: "Tunde and two guests, one hour of jokes, and the room picks the last bit. Gifts go to the performers." },
    { title: "Brunch & Banter", host: "yemi", d: 3, h: 11, online: false, place: "Victoria Island, Lagos", price: "₦5,000", going: 64, cover: photo("besties"), about: "Small brunch with Yemi and friends. Food is included. Bring a friend, the table is long." },
    { title: "Derby Watch Party", host: "emeka", d: 4, h: 17, online: false, place: "Osu, Accra", going: 210, cover: photo("squad"), about: "Big screen, loud room, good food. Wear your colours. Free to come, food and drinks on you." },
    { title: "Afrobeats Listening Party", host: "amara", d: 6, h: 21, online: true, place: "Online · DJ Amara", going: 86, cover: scene.blueRoom, about: "New music first, hot takes after. Bring your requests." },
    { title: "Creator Meetup", host: "kwame", d: 9, h: 14, online: false, place: "Osu, Accra", price: "GH₵ 80", going: 41, cover: scene.camera, about: "Meet other creators, swap tips, take photos. Light food included." },
    { title: "Sunrise Hike", host: "wanjiru", d: 10, h: 5, online: false, place: "Ngong Hills, Nairobi", price: "KSh 1,500", going: 23, cover: scene.mountain, about: "Easy pace, great views. Transport from the CBD included." },
    { title: "Amapiano Dance Class", host: "lerato", d: 12, h: 18, online: true, place: "Online · Lerato", coins: 150, going: 97, cover: S("posters", "lerato-dance.jpg"), about: "Learn three Amapiano steps in an hour. Beginners welcome." },
    { title: "Beach Day Out", host: "fatou", d: 14, h: 13, online: false, place: "Tarkwa Bay, Lagos", going: 120, cover: scene.beach, about: "Boat from Lekki, games on the sand, photos all day." },
  ];
  const eventIds: string[] = [];
  for (const e of eventSeeds) {
    const [row] = await db
      .insert(events)
      .values({ hostId: P(e.host), title: e.title, about: e.about, startsAt: daysAhead(e.d, e.h), online: e.online, place: e.place, coins: e.coins ?? null, price: e.price ?? null, cover: e.cover, baseGoing: e.going })
      .returning({ id: events.id });
    eventIds.push(row!.id);
    const goers = keys.filter((k) => k !== e.host && Math.random() < 0.15).slice(0, 4);
    if (goers.length) await db.insert(tickets).values(goers.map((k) => ({ eventId: row!.id, userId: P(k), code: `YY-${Math.floor(1000 + Math.random() * 8999)}-SMP` })));
  }
  await db.insert(tickets).values([
    { eventId: eventIds[0]!, userId: me, code: "YY-4821-GLW" },
    { eventId: eventIds[2]!, userId: me, code: "YY-1093-BRN" },
  ]);

  /* the tester's inbox */
  const threads: [string, [boolean, string, number][]][] = [
    ["ama", [[true, "Your live today was too sweet 😂", 900], [false, "Ahh Nkechi!! Thank you for the Crown 👑", 120], [false, "Thank you for the Crown!! See you tomorrow", 2]]],
    ["efua", [[false, "You know you were lucky last night", 40], [true, "Lucky?? I won fair and square", 39], [false, "Ludo rematch tonight?", 18]]],
    ["zainab", [[true, "Is the green one still available?", 80], [false, "The green one is available in your size", 60]]],
    ["kofi", [[false, "Did you see that match?", 200], [true, "haha that goal was crazy", 180]]],
    ["yemi", [[false, "Want to come on the podcast next week?", 1500]]],
  ];
  for (const [who, lines] of threads) {
    const other = P(who);
    const [aId, bId] = me < other ? [me, other] : [other, me];
    const [conv] = await db
      .insert(conversations)
      .values({ aId, bId, startedBy: other, accepted: true, lastAt: minutesAgo(lines[lines.length - 1]![2]), aReadAt: aId === me ? minutesAgo(who === "ama" || who === "efua" ? 500 : 0) : null, bReadAt: bId === me ? minutesAgo(who === "ama" || who === "efua" ? 500 : 0) : null })
      .returning({ id: conversations.id });
    if (who === "ama") await db.insert(messages).values({ conversationId: conv!.id, senderId: me, giftId: "crown", giftCoins: 199, createdAt: minutesAgo(905) });
    await db.insert(messages).values(lines.map(([mine, text, m]) => ({ conversationId: conv!.id, senderId: mine ? me : other, text, createdAt: minutesAgo(m) })));
  }
  for (const [who, text, m] of [["jabari", "Yo! Can we do a collab live this weekend?", 60], ["naledi", "Hi, I loved your jollof video. Recipe please?", 300], ["olu", "Hello 👋🏾", 2900]] as const) {
    const other = P(who);
    const [aId, bId] = me < other ? [me, other] : [other, me];
    const [conv] = await db.insert(conversations).values({ aId, bId, startedBy: other, accepted: false, lastAt: minutesAgo(m) }).returning({ id: conversations.id });
    await db.insert(messages).values({ conversationId: conv!.id, senderId: other, text, createdAt: minutesAgo(m) });
  }

  /* the tester's wallet history and earnings */
  await db.insert(ledger).values([
    { userId: me, currency: "coins", amount: 1200, source: "topup", label: "Top up · 1,200 coins (test)", createdAt: minutesAgo(4 * 1440) },
    { userId: me, currency: "coins", amount: -199, source: "gift", label: "Crown to Ama", createdAt: minutesAgo(905) },
    { userId: me, currency: "coins", amount: -500, source: "ticket", label: "Ticket · Glow Up Masterclass", createdAt: minutesAgo(3 * 1440) },
    { userId: me, currency: "coins", amount: -300, source: "house", label: "Glow Gang membership", createdAt: minutesAgo(10 * 1440) },
    { userId: me, currency: "stars", amount: 1840, source: "live_gift", label: "Gifts in your live", createdAt: minutesAgo(1300) },
    { userId: me, currency: "stars", amount: 980, source: "live_gift", label: "Gifts in your live", createdAt: minutesAgo(200) },
    { userId: me, currency: "stars", amount: 600, source: "ticket", label: "Tickets sold · Lagos meetup", createdAt: minutesAgo(5 * 1440) },
    { userId: me, currency: "stars", amount: 450, source: "house", label: "New members · Nkechi's Circle", createdAt: minutesAgo(8 * 1440) },
    { userId: me, currency: "stars", amount: 750, source: "dm_gift", label: "Message gifts", createdAt: minutesAgo(2 * 1440) },
  ]);
  await db.insert(giftSends).values([
    { fromId: P("sade"), toId: me, giftId: "crown", count: 4, coins: 796, createdAt: minutesAgo(200) },
    { fromId: P("chidi"), toId: me, giftId: "mic", count: 5, coins: 100, createdAt: minutesAgo(1300) },
  ]);

  /* the tester's notifications */
  const notes: (typeof notifications.$inferInsert)[] = [
    { userId: me, actorId: P("tolu"), kind: "live", text: "is live: Friday Night Jam", target: { user: P("tolu") }, createdAt: minutesAgo(2) },
    { userId: me, actorId: P("sade"), kind: "gift", text: "sent you 4 Crowns in your live", target: { user: P("sade") }, createdAt: minutesAgo(60) },
    { userId: me, actorId: P("jabari"), kind: "follow", text: "started following you", target: { user: P("jabari") }, createdAt: minutesAgo(120) },
    { userId: me, actorId: P("titi"), kind: "house", text: "posted in Lagos Foodies: who's coming on Saturday?", target: { house: "lagos-foodies" }, createdAt: minutesAgo(240) },
    { userId: me, actorId: P("tunde"), kind: "event", text: "is hosting Comedy Night tomorrow at 8 PM", target: { event: eventIds[1]! }, image: S("posters", "tunde-live.jpg"), createdAt: minutesAgo(360) },
    { userId: me, actorId: P("yemi"), kind: "mention", text: "mentioned you: “@nkechi.vibes come on the podcast!”", target: { user: P("yemi") }, createdAt: minutesAgo(1500), readAt: new Date() },
    { userId: me, actorId: P("grace"), kind: "follow", text: "started following you", target: { user: P("grace") }, createdAt: minutesAgo(1600), readAt: new Date() },
    { userId: me, actorId: P("adaeze"), kind: "event", text: "confirmed your ticket for Glow Up Masterclass", target: { event: eventIds[0]! }, image: scene.mirror, createdAt: minutesAgo(4 * 1440), readAt: new Date() },
  ];
  await db.insert(notifications).values(notes);

  /* who visited the tester's profile */
  const visits: [string, string | null, number][] = [
    ["jabari", "live", 25], ["naledi", "discover", 90], ["olu", "search", 180], ["sade", "live", 300],
    ["kwame", null, 700], ["imani", "story", 1500], ["segun", "nearby", 2900], ["wanjiru", "discover", 6000],
  ];
  await db.insert(profileVisits).values(visits.map(([k, via, ago]) => ({ userId: me, visitorId: P(k), via, at: minutesAgo(ago) }))).onConflictDoNothing();

  console.log(`Seeded ${keys.length} sample people, ${liveSeeds.length} lives, ${houseSeeds.length} houses, ${eventSeeds.length} events.`);
  await seedWorld();
  if (!process.env.SEED_TESTER_PASSWORD) console.log(`Tester: tester@yapyap.test / ${testerPassword}`);
}

try {
  await main();
} finally {
  await pool.end();
}
